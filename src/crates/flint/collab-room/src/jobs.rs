//! Local-only grant versions, durable execution leases and delivery fencing.
#[cfg(any(feature = "runtime", test))]
use crate::{CollabRoomError as Error, CollabRoomManager};
use crate::{CollabRoomResult as Result, TriggeredMention, journal::*, policy::PolicyGuard};
use flint_collab_protocol::{now_unix_secs, ChatMessagePayload, SignedRoomEnvelope, SenderRole, RoomAccessTier};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::PathBuf;

#[cfg(any(feature = "runtime", test))]
use crate::engine::HandoffJobTrigger;

pub(crate) fn replace_binding(db:&Connection, id:&str, change:Option<Option<PathBuf>>) -> Result<()> {
    let root=change.as_ref().and_then(|x|x.as_ref()).and_then(|x|x.to_str());
    db.execute("INSERT INTO local_bindings(room_agent_id,root,revision) VALUES(?1,?2,1)
        ON CONFLICT(room_agent_id) DO UPDATE SET revision=revision+1,root=CASE WHEN ?3 THEN excluded.root ELSE root END",params![id,root,change.is_some()])?;
    db.execute("DELETE FROM agent_sessions WHERE room_agent_id=?1",[id])?;
    db.execute("UPDATE mention_jobs SET status='revoked', completed_at=?2 WHERE room_agent_id=?1 AND status IN ('running','pending')",params![id,now_unix_secs()])?;
    Ok(())
}

pub(crate) fn binding(db:&Connection, agent:&str)->Result<(i64,Option<String>)>{
    Ok(db.query_row("SELECT revision,root FROM local_bindings WHERE room_agent_id=?1",[agent],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.unwrap_or_default())
}

pub(crate) fn enqueue(db:&Connection,me:&str,env:&SignedRoomEnvelope,chat:ChatMessagePayload,online:bool)->Result<Vec<TriggeredMention>> {
    let mut jobs=Vec::new();
    if chat.mentions.is_empty() || chat.sender_role==SenderRole::System {return Ok(jobs);}
    let Some(sender)=get_member_conn(db,&env.sender_device_id)?.filter(|s|s.active && s.joined_epoch<=env.epoch) else {return Ok(jobs)};
    if !get_member_conn(db,me)?.is_some_and(|s|s.active && s.joined_epoch<=env.epoch){return Ok(jobs)}
    for agent in list_local_agent_grants_conn(db)? {
        if agent.principal_id!=me || !chat.mentions.iter().any(|m|m.room_agent_id==agent.room_agent_id && m.principal_id.as_deref().is_none_or(|p| p==me)) {continue;}
        // Allow Agent-to-Agent handoff mentions ONLY for `dot_webhook` targets (never self-mentions),
        // bounded by `dot_thread_hops` circuit-breaker in `DispatchingCollabInvoker`.
        if chat.sender_role==SenderRole::Agent {
            if !agent.is_dot_webhook() {continue;}
            if chat.sender_agent_id.as_deref()==Some(agent.room_agent_id.as_str()) {continue;}
        }
        let effective_tier=PolicyGuard::effective_tier(agent.access_tier,agent.offline_access_tier,online);
        let (grant_version,_)=binding(db,&agent.room_agent_id)?;
        if effective_tier!=RoomAccessTier::ReadOnly || grant_version==0 {continue;}
        let t=TriggeredMention{room_id:env.room_id.clone(),event_id:env.event_id.clone(),thread_id:chat.thread_id.clone(),sender_device_id:env.sender_device_id.clone(),sender_display_name:sender.display_name.clone(),sender_role:chat.sender_role,sender_agent_id:chat.sender_agent_id.clone(),body_markdown:chat.body_markdown.clone(),agent,effective_tier,epoch:env.epoch,grant_version};
        if enqueue_mention_job_conn(db,&env.event_id,&t.agent.room_agent_id,&serde_json::to_string(&t)?)? {jobs.push(t);}
    }
    Ok(jobs)
}

#[cfg(any(feature = "runtime", test))]
#[derive(Debug)]
pub(crate) struct Lease {pub trigger:TriggeredMention,pub claim:String}
#[cfg(any(feature = "runtime", test))]
impl Lease {
    pub(crate) fn authorized(&self,db:&Connection,me:&str,online:bool)->Result<Option<PathBuf>> {
        let t=&self.trigger;
        let aid=&t.agent.room_agent_id;
        let (version,root)=binding(db,aid)?;
        if t.epoch==0 || version==0 || version!=t.grant_version || !load_meta_conn(db)?.is_some_and(|m|m.room_id==t.room_id && m.status=="active" && m.current_epoch==t.epoch)
            || !get_member_conn(db,&t.sender_device_id)?.is_some_and(|m|m.active && m.joined_epoch<=t.epoch)
            || !get_member_conn(db,me)?.is_some_and(|m|m.active && m.joined_epoch<=t.epoch)
            || !get_local_agent_grant_conn(db,aid)?.is_some_and(|a|a.principal_id==me && PolicyGuard::effective_tier(a.access_tier,a.offline_access_tier,online)==RoomAccessTier::ReadOnly)
            || !db.query_row("SELECT EXISTS(SELECT 1 FROM mention_jobs WHERE event_id=?1 AND room_agent_id=?2 AND claim=?3 AND status='running' AND lease_until>?4)",params![t.event_id,aid,self.claim,now_unix_secs()],|r|r.get::<_,bool>(0))? { return Ok(None); }
        Ok(Some(root.map(PathBuf::from).unwrap_or_default()))
    }
    pub(crate) fn transition(&self,db:&Connection,to:&str)->Result<()> {
        let n=db.execute("UPDATE mention_jobs SET status=?4,completed_at=CASE WHEN ?4='publishing' THEN NULL ELSE ?5 END,lease_until=NULL WHERE event_id=?1 AND room_agent_id=?2 AND claim=?3 AND status='running'",params![self.trigger.event_id,self.trigger.agent.room_agent_id,self.claim,to,now_unix_secs()])?;
        if n!=1{return Err(Error::InvalidState("expired mention lease".into()));} Ok(())
    }
}
#[cfg(any(feature = "runtime", test))]
impl CollabRoomManager {
    pub(crate) fn claim_mention(&self, room: &str) -> Result<Option<Lease>> {
        self.claim_mention_with_lease_secs(room, 90)
    }

    pub(crate) fn claim_mention_with_lease_secs(
        &self,
        room: &str,
        lease_secs: i64,
    ) -> Result<Option<Lease>> {
        let mut journal = self.open_existing_journal(room)?;
        journal.with_immediate_tx(|db| {
            let now = now_unix_secs();
            let claim = uuid::Uuid::new_v4().to_string();
            let payload: Option<String> = db
                .query_row(
                    "UPDATE mention_jobs
                     SET claim = ?1, lease_until = ?2, status = 'running', completed_at = NULL
                     WHERE rowid = (
                         SELECT rowid FROM mention_jobs
                         WHERE status = 'pending'
                            OR (status = 'running' AND COALESCE(lease_until, 0) <= ?3)
                         ORDER BY created_at, rowid LIMIT 1
                     )
                     AND (status = 'pending' OR (status = 'running' AND COALESCE(lease_until, 0) <= ?3))
                     RETURNING payload_json",
                    params![claim, now + lease_secs, now],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(raw) = payload else {
                return Ok(None);
            };
            match serde_json::from_str::<TriggeredMention>(&raw) {
                Ok(trigger) if trigger.room_id == room => Ok(Some(Lease { trigger, claim })),
                _ => {
                    db.execute(
                        "UPDATE mention_jobs SET status = 'failed', completed_at = ?1 WHERE claim = ?2",
                        params![now, claim],
                    )?;
                    Ok(None)
                }
            }
        })
    }

    pub(crate) fn check_lease(&self, l: &Lease, online: bool, renew: bool) -> Result<PathBuf> {
        let mut journal = self.open_existing_journal(&l.trigger.room_id)?;
        journal.with_immediate_tx(|db| {
            let path = l
                .authorized(db, &self.device_id(), online)?
                .ok_or_else(|| Error::PermissionDenied("stale mention".into()))?;
            if !path.as_os_str().is_empty() && self.validate_project_root(&path)? != path {
                return Err(Error::InvalidPath("project moved".into()));
            }
            if renew {
                db.execute(
                    "UPDATE mention_jobs SET lease_until = ?1 WHERE claim = ?2 AND status = 'running'",
                    params![now_unix_secs() + 90, l.claim],
                )?;
            }
            Ok(path)
        })
    }

    pub(crate) fn end_lease(&self, l: &Lease, status: &str) -> Result<()> {
        let j = self.open_existing_journal(&l.trigger.room_id)?;
        l.transition(&j.conn, status)
    }

    /// Atomically re-verify authorization, append the Agent reply event, enqueue it for
    /// durable broadcast retry, and mark the leased mention job `completed` in ONE tx (P0-R07, P1-R05).
    pub(crate) fn commit_mention_reply(
        &self,
        lease: &Lease,
        reply_markdown: String,
        agent_display_name: String,
        online: bool,
    ) -> Result<(TimelineItem, SignedRoomEnvelope)> {
        let room_id = lease.trigger.room_id.clone();
        let mut journal = self.open_existing_journal(&room_id)?;
        journal.with_immediate_tx(|tx| {
            let _ = lease
                .authorized(tx, &self.device_id(), online)?
                .ok_or_else(|| {
                    Error::PermissionDenied("mention authorization revoked before reply commit".into())
                })?;
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| Error::RoomNotFound(room_id.clone()))?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                Error::MissingEpochKey {
                    room_id: room_id.clone(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = flint_collab_protocol::RoomEventPayload::chat_message(
                ChatMessagePayload {
                    thread_id: lease.trigger.thread_id.clone(),
                    body_markdown: reply_markdown,
                    mentions: Vec::new(),
                    reply_to_event_id: Some(lease.trigger.event_id.clone()),
                    sender_role: SenderRole::Agent,
                    sender_agent_id: Some(lease.trigger.agent.room_agent_id.clone()),
                    sender_display_name: Some(agent_display_name),
                },
            )?;
            let env = self.append_local_event_tx(tx, &room_id, meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            lease.transition(tx, "completed")?;
            let item = TimelineItem {
                event_id: env.event_id.clone(),
                room_id: env.room_id.clone(),
                epoch: env.epoch,
                sender_device_id: env.sender_device_id.clone(),
                sender_seq: env.sender_seq,
                hlc: env.hlc.clone(),
                kind: payload.kind.clone(),
                thread_id: lease.trigger.thread_id.clone(),
                schema_version: payload.schema_version,
                payload,
                degraded: false,
                received_at: now_unix_secs(),
            };
            Ok((item, env))
        })
    }
}

// ============================================================================
// Phase 2: durable handoff execution leases (same fencing as @mention leases)
// ============================================================================

#[cfg(any(feature = "runtime", test))]
#[derive(Debug)]
pub(crate) struct HandoffLease {
    pub trigger: HandoffJobTrigger,
    pub claim: String,
}

#[cfg(any(feature = "runtime", test))]
impl CollabRoomManager {
    pub(crate) fn claim_handoff(&self, room: &str) -> Result<Option<HandoffLease>> {
        self.claim_handoff_with_lease_secs(room, 300)
    }

    pub(crate) fn claim_handoff_with_lease_secs(
        &self,
        room: &str,
        lease_secs: i64,
    ) -> Result<Option<HandoffLease>> {
        let mut journal = self.open_existing_journal(room)?;
        journal.with_immediate_tx(|db| {
            let now = now_unix_secs();
            let claim = uuid::Uuid::new_v4().to_string();
            let payload: Option<String> = db
                .query_row(
                    "UPDATE handoff_jobs
                     SET claim = ?1, lease_until = ?2, status = 'running', completed_at = NULL
                     WHERE rowid = (
                         SELECT rowid FROM handoff_jobs
                         WHERE status = 'pending'
                            OR (status = 'running' AND COALESCE(lease_until, 0) <= ?3)
                         ORDER BY created_at, rowid LIMIT 1
                     )
                     AND (status = 'pending' OR (status = 'running' AND COALESCE(lease_until, 0) <= ?3))
                     RETURNING payload_json",
                    params![claim, now + lease_secs, now],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(raw) = payload else {
                return Ok(None);
            };
            match serde_json::from_str::<HandoffJobTrigger>(&raw) {
                Ok(trigger) if trigger.room_id == room => Ok(Some(HandoffLease { trigger, claim })),
                _ => {
                    db.execute(
                        "UPDATE handoff_jobs SET status = 'failed', completed_at = ?1 WHERE claim = ?2",
                        params![now, claim],
                    )?;
                    Ok(None)
                }
            }
        })
    }

    pub(crate) fn check_handoff_lease(
        &self,
        l: &HandoffLease,
        online: bool,
        renew: bool,
    ) -> Result<PathBuf> {
        let mut journal = self.open_existing_journal(&l.trigger.room_id)?;
        journal.with_immediate_tx(|db| {
            let path = l
                .authorized(db, &self.device_id(), online)?
                .ok_or_else(|| Error::PermissionDenied("stale handoff".into()))?;
            if !path.as_os_str().is_empty() && self.validate_project_root(&path)? != path {
                return Err(Error::InvalidPath("project moved".into()));
            }
            if renew {
                db.execute(
                    "UPDATE handoff_jobs SET lease_until = ?1 WHERE claim = ?2 AND status = 'running'",
                    params![now_unix_secs() + 300, l.claim],
                )?;
            }
            Ok(path)
        })
    }

    pub(crate) fn end_handoff_lease(&self, l: &HandoffLease, status: &str) -> Result<()> {
        let mut j = self.open_existing_journal(&l.trigger.room_id)?;
        j.with_immediate_tx(|db| {
            let n = db.execute(
                "UPDATE handoff_jobs SET status = ?4, completed_at = ?5, lease_until = NULL
                 WHERE handoff_id = ?1 AND room_agent_id = ?2 AND claim = ?3 AND status = 'running'",
                params![
                    l.trigger.handoff.handoff_id,
                    l.trigger.agent.room_agent_id,
                    l.claim,
                    status,
                    now_unix_secs()
                ],
            )?;
            if n != 1 {
                return Err(Error::InvalidState("expired handoff lease".into()));
            }
            Ok(())
        })
    }

    /// Atomically re-verify handoff authorization, append the Agent reply event, enqueue it for
    /// durable broadcast retry, and mark the leased handoff job `completed` in ONE tx (Phase 2).
    pub(crate) fn commit_handoff_reply(
        &self,
        lease: &HandoffLease,
        reply_markdown: String,
        agent_display_name: String,
        online: bool,
    ) -> Result<(TimelineItem, SignedRoomEnvelope)> {
        let room_id = lease.trigger.room_id.clone();
        let mut journal = self.open_existing_journal(&room_id)?;
        journal.with_immediate_tx(|tx| {
            let _ = lease
                .authorized(tx, &self.device_id(), online)?
                .ok_or_else(|| {
                    Error::PermissionDenied("handoff authorization revoked before reply commit".into())
                })?;
            let meta = load_meta_conn(tx)?.ok_or_else(|| Error::RoomNotFound(room_id.clone()))?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                Error::MissingEpochKey {
                    room_id: room_id.clone(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = flint_collab_protocol::RoomEventPayload::chat_message(
                ChatMessagePayload {
                    thread_id: lease.trigger.thread_id.clone(),
                    body_markdown: reply_markdown,
                    mentions: Vec::new(),
                    reply_to_event_id: Some(lease.trigger.event_id.clone()),
                    sender_role: SenderRole::Agent,
                    sender_agent_id: Some(lease.trigger.agent.room_agent_id.clone()),
                    sender_display_name: Some(agent_display_name),
                },
            )?;
            let env = self.append_local_event_tx(tx, &room_id, meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            let n = tx.execute(
                "UPDATE handoff_jobs SET status = 'completed', completed_at = ?5, lease_until = NULL
                 WHERE handoff_id = ?1 AND room_agent_id = ?2 AND claim = ?3 AND status = 'running'",
                params![
                    lease.trigger.handoff.handoff_id,
                    lease.trigger.agent.room_agent_id,
                    lease.claim,
                    now_unix_secs()
                ],
            )?;
            if n != 1 {
                return Err(Error::InvalidState("expired handoff lease".into()));
            }
            let item = TimelineItem {
                event_id: env.event_id.clone(),
                room_id: env.room_id.clone(),
                epoch: env.epoch,
                sender_device_id: env.sender_device_id.clone(),
                sender_seq: env.sender_seq,
                hlc: env.hlc.clone(),
                kind: payload.kind.clone(),
                thread_id: lease.trigger.thread_id.clone(),
                schema_version: payload.schema_version,
                payload,
                degraded: false,
                received_at: now_unix_secs(),
            };
            Ok((item, env))
        })
    }
}

#[cfg(any(feature = "runtime", test))]
impl HandoffLease {
    fn authorized(
        &self,
        db: &Connection,
        me: &str,
        online: bool,
    ) -> Result<Option<PathBuf>> {
        let t = &self.trigger;
        let aid = &t.agent.room_agent_id;
        let (version, root) = binding(db, aid)?;
        if t.epoch == 0
            || version == 0
            || version != t.grant_version
            || !load_meta_conn(db)?.is_some_and(|m| {
                m.room_id == t.room_id
                    && m.status == "active"
                    && m.current_epoch == t.epoch
            })
            || !get_member_conn(db, &t.sender_device_id)?
                .is_some_and(|m| m.active && m.joined_epoch <= t.epoch)
            || !get_member_conn(db, me)?.is_some_and(|m| m.active && m.joined_epoch <= t.epoch)
            || !get_local_agent_grant_conn(db, aid)?.is_some_and(|a| {
                a.principal_id == me
                    && PolicyGuard::effective_tier(a.access_tier, a.offline_access_tier, online)
                        .allows_agent_trigger()
            })
            || !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM handoff_jobs WHERE handoff_id = ?1 AND room_agent_id = ?2 AND claim = ?3 AND status = 'running' AND lease_until > ?4)",
                params![t.handoff.handoff_id, aid, self.claim, now_unix_secs()],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(None);
        }
        Ok(Some(root.map(PathBuf::from).unwrap_or_default()))
    }
}
