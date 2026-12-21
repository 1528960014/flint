/**
 * CollabHandoffCard — timeline cards for `handoff.dispatch` / `handoff.ack`
 * Autopilot relay events.
 *
 * Dispatch cards show the target agent, objective, expected action, done
 * criteria and artifact refs; ack cards merge into a compact status strip.
 */

import React from 'react';
import { ArrowRightLeft, CheckCircle2, CircleDashed, CircleX, Handshake } from 'lucide-react';
import type { RoomHandoffStatus } from './types';

export interface CollabHandoffDispatchCardProps {
  handoff: {
    handoffId: string;
    autopilotRunId: string;
    hopIndex: number;
    targetAgentId: string;
    objective: string;
    expectedAction: string;
    doneCriteria: string[];
    summary: string;
    artifactRefs: string[];
  };
  /** Latest ack status merged from a follow-up `handoff.ack` (if any). */
  ackStatus?: RoomHandoffStatus | null;
  ackNote?: string | null;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export interface CollabHandoffAckCardProps {
  handoffId: string;
  status: Exclude<RoomHandoffStatus, 'dispatched'>;
  note: string | null;
  t: (key: string, options?: Record<string, unknown>) => string;
}

const ACK_STATUS_TONE: Record<RoomHandoffStatus, string> = {
  dispatched: 'is-dispatched',
  claimed: 'is-claimed',
  completed: 'is-completed',
  rejected: 'is-rejected',
  yielded: 'is-yielded',
};

/** Ack status key for i18n lookup. */
export function handoffStatusKey(status: RoomHandoffStatus): string {
  return `collabRoom.handoff.status.${status}`;
}

export const CollabHandoffDispatchCard: React.FC<CollabHandoffDispatchCardProps> = ({
  handoff,
  ackStatus,
  ackNote,
  t,
}) => {
  const StatusGlyph = ackStatus === 'completed' ? CheckCircle2 : ackStatus ? Handshake : CircleDashed;
  return (
    <article
      className="collab-room__handoff-card"
      data-testid={`collab-handoff-card-${handoff.handoffId}`}
      data-event-id={`handoff:${handoff.handoffId}`}
    >
      <header className="collab-room__handoff-head">
        <span className="collab-room__handoff-glyph" aria-hidden="true">
          <ArrowRightLeft size={13} />
        </span>
        <span className="collab-room__handoff-title">{t('collabRoom.handoff.title')}</span>
        <span className="collab-room__handoff-hop">
          {t('collabRoom.handoff.hop', { hop: handoff.hopIndex })}
        </span>
        <span
          className={`collab-room__handoff-state ${ackStatus ? ACK_STATUS_TONE[ackStatus] : 'is-dispatched'}`}
          data-testid={`collab-handoff-status-${handoff.handoffId}`}
        >
          <StatusGlyph size={11} aria-hidden="true" />
          <span>
            {t(ackStatus ? handoffStatusKey(ackStatus) : 'collabRoom.handoff.status.dispatched')}
          </span>
        </span>
      </header>

      <p className="collab-room__handoff-target">
        {t('collabRoom.handoff.target', { agent: handoff.targetAgentId })}
      </p>
      <p className="collab-room__handoff-objective">{handoff.objective}</p>

      {handoff.expectedAction && (
        <p className="collab-room__handoff-expected">
          <span className="collab-room__kv-label">{t('collabRoom.handoff.expectedAction')}</span>
          <span>{handoff.expectedAction}</span>
        </p>
      )}

      {handoff.doneCriteria.length > 0 && (
        <ul className="collab-room__handoff-criteria" data-testid="collab-handoff-criteria">
          {handoff.doneCriteria.map((criterion, idx) => (
            <li key={idx}>{criterion}</li>
          ))}
        </ul>
      )}

      {handoff.artifactRefs.length > 0 && (
        <div className="collab-room__handoff-artifacts">
          {handoff.artifactRefs.map(ref => (
            <code key={ref} className="collab-room__handoff-artifact-ref" title={ref}>
              {ref}
            </code>
          ))}
        </div>
      )}

      {ackStatus && ackNote && (
        <p className="collab-room__handoff-acknote">{ackNote}</p>
      )}
    </article>
  );
};

const ACK_GLYPH = {
  claimed: Handshake,
  completed: CheckCircle2,
  rejected: CircleX,
  yielded: CircleDashed,
} as const;

export const CollabHandoffAckCard: React.FC<CollabHandoffAckCardProps> = ({
  handoffId,
  status,
  note,
  t,
}) => {
  const Glyph = ACK_GLYPH[status];
  return (
    <article
      className={`collab-room__handoff-ack ${ACK_STATUS_TONE[status]}`}
      data-testid={`collab-handoff-ack-${handoffId}`}
      data-event-id={`handoff-ack:${handoffId}`}
    >
      <span className="collab-room__handoff-ack-glyph" aria-hidden="true">
        <Glyph size={12} />
      </span>
      <span className="collab-room__handoff-ack-text">
        {t('collabRoom.handoff.ackTitle', {
          status: t(handoffStatusKey(status)),
        })}
      </span>
      {note && <span className="collab-room__handoff-ack-note">{note}</span>}
    </article>
  );
};

export default CollabHandoffDispatchCard;
