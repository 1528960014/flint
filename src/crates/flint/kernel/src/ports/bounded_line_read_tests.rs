use super::{stream_line_range, WorkspaceError, WorkspaceLineRead, LINE_READ_BLOCK};
use std::io::{self, Cursor, Read, Seek, Write};
use tokio_util::sync::CancellationToken;

#[test]
fn first_100_lines_of_eight_mib_bound_underlying_io_and_output() {
    const FILE_BYTES: usize = 8 * 1024 * 1024;
    let row = format!("{}\n", "x".repeat(127));
    let source = row.repeat(FILE_BYTES / row.len());
    let mut file = tempfile::tempfile().unwrap();
    file.write_all(source.as_bytes()).unwrap();
    file.rewind().unwrap();

    // Measure bytes actually read from the file, not the size of the selected text.
    // stream_line_range receives only Read, so the underlying cursor advances by
    // exactly the sum of the successful reads, including buffering and lookahead.
    let window = stream_line_range(&mut file, 1..=100, 48_000, &CancellationToken::new()).unwrap();
    let bytes_read = file.stream_position().unwrap();
    assert!(
        (12_800..=32 * 1024).contains(&bytes_read),
        "{bytes_read} bytes read"
    );
    assert_eq!(window.text, row.repeat(100));
    assert!(!window.truncated);
    assert_eq!(window.total_lines, None);

    let legacy = WorkspaceLineRead::from_text(&source, 1..=100, 48_000);
    assert_eq!(legacy.text, window.text);
    assert!(!legacy.truncated);
    assert_eq!(legacy.total_lines, Some((FILE_BYTES / row.len()) as u64));
}

#[test]
fn exact_windows_match_legacy_at_eof() {
    for (source, range, budget, expected, total, truncated) in [
        ("", 1..=2, 20, "", 0, false),
        ("\r\none\r\ntwo\nlast", 2..=3, 20, "one\r\ntwo\n", 4, false),
        ("a\n\n", 2..=5, 20, "\n", 2, false),
        ("a\n\n", 3..=5, 20, "", 2, false),
        ("a\né界🙂", 2..=3, 3, "é界🙂", 2, false),
        ("a\né界🙂", 2..=3, 2, "é界", 2, true),
    ] {
        let streamed = stream_line_range(
            source.as_bytes(),
            range.clone(),
            budget,
            &CancellationToken::new(),
        )
        .unwrap();
        let legacy = WorkspaceLineRead::from_text(source, range, budget);
        for window in [streamed, legacy] {
            assert_eq!(window.text, expected);
            assert_eq!(window.truncated, truncated);
            assert_eq!(window.total_lines, Some(total));
        }
    }
}

#[test]
fn split_utf8_scalar_in_skipped_line_and_long_unterminated_requested_line() {
    let source = format!(
        "{}🙂\r\n{}",
        "x".repeat(LINE_READ_BLOCK - 1),
        "界".repeat(80_000)
    );
    let mut reader = Cursor::new(source.as_bytes());
    let window = stream_line_range(&mut reader, 2..=2, 100, &CancellationToken::new()).unwrap();
    assert_eq!(window.text, "界".repeat(100));
    assert!(window.truncated);
    assert_eq!(window.total_lines, None);
    assert!(reader.position() <= 32 * 1024);
}

#[test]
fn invalid_utf8_in_scanned_text_is_an_error() {
    for source in [
        b"\xff\nvalid\n".as_slice(),
        b"skip\n\xff",
        b"skip\n\xf0\x9f",
    ] {
        let result = stream_line_range(source, 2..=2, 100, &CancellationToken::new());
        assert!(
            matches!(result, Err(WorkspaceError::Io(e)) if e.kind() == io::ErrorKind::InvalidData)
        );
    }
}

#[test]
fn cancellation_while_skipping_a_long_line_stops_further_io() {
    struct CancelOnRead(CancellationToken);
    impl Read for CancelOnRead {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            assert!(
                !self.0.is_cancelled(),
                "attempted another read after cancellation"
            );
            buf.fill(b'x');
            self.0.cancel();
            Ok(buf.len())
        }
    }

    let cancel = CancellationToken::new();
    let result = stream_line_range(CancelOnRead(cancel.clone()), 100..=101, 80, &cancel);
    assert!(matches!(result, Err(WorkspaceError::Cancelled)));
}
