use anyhow::Result;
use clap::Subcommand;
use openbitfun_core::flint_items::{
    AddItemLink, CloseItem, CreateItem, FlintItem, ItemKey, ItemQuestion, ItemQuestionOption,
    ItemStatus, ItemStore, LinkKind, UpdateItem,
};
use std::io::{self, Write};

#[derive(Debug, Subcommand)]
pub(crate) enum Action {
    /// List active items, or include closed items with --all.
    List {
        #[arg(long)]
        all: bool,
        #[arg(long)]
        json: bool,
    },
    /// Show an item, its links and ordered history.
    Show {
        number: i64,
        #[arg(long)]
        json: bool,
    },
    /// Create a planned item.
    Add {
        #[arg(long)]
        title: String,
        #[arg(long)]
        done_means: String,
        #[arg(long, default_value = "")]
        description: String,
    },
    /// Update an item; --ask moves it to needs_you unless --status is supplied.
    Set {
        number: i64,
        #[arg(long)]
        status: Option<ItemStatus>,
        #[arg(long)]
        expected_version: Option<i64>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        comment: Option<String>,
        #[arg(long)]
        ask: Option<String>,
        #[arg(long, requires = "ask")]
        option: Vec<String>,
    },
    /// Comment on an item or answer its outstanding question.
    Comment {
        number: i64,
        #[arg(long)]
        text: String,
    },
    /// Link a worker, PR, URL, session, or worktree.
    Link {
        number: i64,
        #[arg(long)]
        kind: LinkKind,
        #[arg(long)]
        target: String,
        #[arg(long)]
        label: Option<String>,
    },
    /// Mark an item done.
    Done { number: i64 },
    /// Cancel an item with a reason recorded in its history.
    Cancel {
        number: i64,
        #[arg(long)]
        reason: String,
    },
}

pub(crate) fn run(action: Action) -> Result<()> {
    openbitfun_core::infrastructure::app_paths::register_flint_host_paths();
    execute(&ItemStore::product()?, action, &mut io::stdout().lock())
}

fn execute(store: &ItemStore, action: Action, out: &mut impl Write) -> Result<()> {
    let author = "owner";
    let detail = match action {
        Action::List { all, json } => {
            let items = store.list(all)?;
            if json {
                return print_json(out, &items);
            }
            for item in items {
                print_summary(out, &item)?;
            }
            return Ok(());
        }
        Action::Show { number, json } => {
            let detail = store.get(&ItemKey::Number(number))?;
            if json {
                return print_json(out, &detail);
            }
            print_summary(out, &detail.item)?;
            writeln!(out, "Done means: {}", detail.item.done_means)?;
            if !detail.item.description.is_empty() {
                writeln!(out, "{}", detail.item.description)?;
            }
            if let Some(note) = detail.item.waiting_note {
                writeln!(out, "Waiting: {note}")?;
            }
            for question in detail.item.questions {
                writeln!(out, "Question: {}", question.prompt)?;
                for option in question.options {
                    writeln!(out, "  {}", option.label)?;
                }
            }
            for link in detail.item.links {
                writeln!(out, "{}: {}", link.kind, link.target)?;
            }
            for event in detail.events {
                writeln!(
                    out,
                    "{} {} [{}] {}",
                    event.seq, event.kind, event.author, event.body
                )?;
            }
            return Ok(());
        }
        Action::Add {
            title,
            done_means,
            description,
        } => store.create(
            CreateItem {
                title,
                description,
                done_means,
                ..Default::default()
            },
            author,
        )?,
        Action::Set {
            number,
            status,
            expected_version,
            note,
            comment,
            ask,
            option,
        } => {
            let questions = ask.map(|question| {
                vec![ItemQuestion {
                    id: uuid::Uuid::new_v4().to_string(),
                    prompt: question,
                    options: option
                        .into_iter()
                        .map(|label| ItemQuestionOption {
                            label,
                            description: None,
                            recommended: None,
                        })
                        .collect(),
                    ..Default::default()
                }]
            });
            store.update(
                &ItemKey::Number(number),
                UpdateItem {
                    expected_version,
                    status: status.or_else(|| questions.as_ref().map(|_| ItemStatus::NeedsYou)),
                    waiting_note: note,
                    comment,
                    questions,
                    ..Default::default()
                },
                author,
            )?
        }
        Action::Comment { number, text } => {
            let key = ItemKey::Number(number);
            store.comment(&key, author, &text, None, None, &[])?;
            return print_summary(
                out,
                &store
                    .get_item(&key)?
                    .ok_or_else(|| anyhow::anyhow!("Item not found: {key:?}"))?,
            );
        }
        Action::Link {
            number,
            kind,
            target,
            label,
        } => store.link(
            &ItemKey::Number(number),
            author,
            AddItemLink {
                kind,
                target,
                label,
                status: None,
            },
        )?,
        Action::Done { number } => store.close(
            &ItemKey::Number(number),
            CloseItem {
                status: ItemStatus::Done,
                reason: None,
                expected_version: None,
            },
            author,
        )?,
        Action::Cancel { number, reason } => {
            anyhow::ensure!(!reason.trim().is_empty(), "reason cannot be empty");
            store.close(
                &ItemKey::Number(number),
                CloseItem {
                    status: ItemStatus::Cancelled,
                    reason: Some(reason),
                    expected_version: None,
                },
                author,
            )?
        }
    };
    print_summary(out, &detail.item)
}

fn print_summary(out: &mut impl Write, item: &FlintItem) -> Result<()> {
    writeln!(
        out,
        "#{} [{}] {} (v{})",
        item.number, item.status, item.title, item.version
    )?;
    Ok(())
}

fn print_json(out: &mut impl Write, value: &impl serde::Serialize) -> Result<()> {
    serde_json::to_writer(&mut *out, value)?;
    writeln!(out)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use serde_json::Value;

    fn parse(args: &[&str]) -> Action {
        match crate::Cli::try_parse_from(["flint", "item"].into_iter().chain(args.iter().copied()))
            .unwrap()
            .command
        {
            Some(crate::Commands::Item { action }) => action,
            _ => panic!("Expected item action"),
        }
    }

    #[test]
    fn item_cli_round_trips_questions_links_and_closed_state() {
        let dir = tempfile::tempdir().unwrap();
        let store = ItemStore::at(dir.path().join("items.db"));
        let run = |args: &[&str]| {
            let mut out = Vec::new();
            execute(&store, parse(args), &mut out).unwrap();
            String::from_utf8(out).unwrap()
        };
        run(&["add", "--title", "Ship", "--done-means", "Merged"]);
        run(&[
            "set",
            "1",
            "--expected-version",
            "1",
            "--ask",
            "Which?",
            "--option",
            "a",
            "--option",
            "b",
        ]);
        let detail: Value = serde_json::from_str(&run(&["show", "1", "--json"])).unwrap();
        assert_eq!(
            detail["questions"][0]["options"],
            serde_json::json!([{"label":"a"}, {"label":"b"}])
        );
        assert_eq!(detail["status"], "needs_you");
        run(&["comment", "1", "--text", "b"]);
        run(&[
            "link",
            "1",
            "--kind",
            "pr",
            "--target",
            "https://example.com/pull/1",
        ]);
        let detail: Value = serde_json::from_str(&run(&["show", "1", "--json"])).unwrap();
        assert_eq!(detail["status"], "in_progress");
        assert_eq!(detail["links"][0]["kind"], "pr");
        run(&["cancel", "1", "--reason", "Obsolete"]);
        assert_eq!(run(&["list", "--json"]).trim(), "[]");
        let all: Value = serde_json::from_str(&run(&["list", "--all", "--json"])).unwrap();
        assert_eq!(all[0]["status"], "cancelled");
    }

    #[test]
    fn item_cli_rejects_incomplete_and_invalid_commands() {
        for args in [
            ["flint", "item", "set", "1", "--option", "orphan"],
            ["flint", "item", "set", "1", "--status", "unknown"],
        ] {
            assert!(crate::Cli::try_parse_from(args).is_err());
        }
        assert!(crate::Cli::try_parse_from(["flint", "item", "cancel", "1"]).is_err());
    }
}
