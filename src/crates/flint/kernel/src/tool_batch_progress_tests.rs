use super::*;

#[test]
fn repeat_needs_the_same_failure_without_new_evidence_and_is_advisory_once() {
    use BatchObservation::{Evidence as E, Failure as F};
    let mut tracker = TurnBatchTracker::default();
    assert_eq!(
        tracker.feedback(0, &[F(7), F(7)]),
        None,
        "siblings aren't a loop"
    );
    assert_eq!(tracker.feedback(0, &[F(8)]), None, "different diagnostic");
    assert_eq!(
        tracker.feedback(0, &[F(7), E(1)]),
        None,
        "new evidence in mixed batch"
    );
    assert_eq!(
        tracker.feedback(0, &[E(2)]),
        None,
        "new evidence in later batch"
    );
    assert_eq!(
        tracker.feedback(0, &[F(7)]),
        None,
        "first retry after discovery"
    );
    assert!(
        tracker.feedback(0, &[F(7), E(2)]).is_some(),
        "rereading old evidence is not progress"
    );
    assert_eq!(
        tracker.feedback(0, &[F(7)]),
        None,
        "only one nudge for that failure"
    );
}

#[test]
fn a_mutation_in_a_mixed_batch_invalidates_the_old_baseline() {
    use BatchObservation::{Failure as F, PossibleFileChange as Edit};
    let mut tracker = TurnBatchTracker::default();
    for _ in 0..3 {
        assert_eq!(tracker.feedback(0, &[Edit, F(5)]), None);
        assert_eq!(tracker.feedback(0, &[F(5)]), None);
        assert!(tracker.feedback(0, &[F(5)]).is_some());
        assert_eq!(tracker.feedback(0, &[F(5)]), None);
    }
}

#[test]
fn a_change_between_batches_invalidates_a_matching_failure() {
    let mut tracker = TurnBatchTracker::default();
    let failed = &[BatchObservation::Failure(7)];
    assert_eq!(tracker.feedback(4, failed), None);
    assert_eq!(tracker.feedback(5, failed), None);
    assert!(tracker.feedback(5, failed).is_some());
}

#[test]
fn archive_and_duration_noise_do_not_change_the_failure_but_new_diagnostics_do() {
    let observe = |message: &str, archive: &str, seconds: f64| {
        let text = format!("{message} (full output: {archive})\n[exit 1, {seconds:.1}s]\r\n");
        BatchCompletion::new(&json!({"command":"run check"})).observation(
            "shell",
            ToolOutput {
                structured_result: Some(json!({
                    "exit_code": 1, "duration_s": seconds, "wall_time_seconds": seconds,
                    "output": text, "output_path": archive,
                })),
                content_for_llm: text,
                is_error: true,
                output_path: Some(archive.into()),
                ..ToolOutput::default()
            },
        )
    };
    let first = observe("failed at a:7", "outputs/1.txt", 0.1);
    assert_eq!(first, observe("failed at a:7", "outputs/2.txt", 12.3));
    assert_ne!(first, observe("failed at b:9", "outputs/3.txt", 0.1));
}
