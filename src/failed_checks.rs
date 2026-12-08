// Collects native failed checks beyond the replay preview
// Keeps a small bounded amount of stream data in memory
// Leaves full evidence validation to the recording normalizer

const LINE_LIMIT: usize = 512;
const CHECK_LIMIT: usize = 64;
const CHECK_PREFIX: &[u8] = b"{\"kind\":\"check\",";

enum LineState {
    Collecting(Vec<u8>),
    Skipping,
}

pub struct FailedChecks {
    state: LineState,
    preview: Vec<Vec<u8>>,
    later: Vec<Vec<u8>>,
    preview_limit: usize,
    bytes_read: usize,
    truncated: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckValues<'a> {
    kind: &'a str,
    site: &'a str,
    pid: Option<&'a str>,
    tid: &'a str,
    seq: &'a str,
    ns: &'a str,
    scope: &'a str,
    parent: &'a str,
    value: &'a str,
    extra: &'a str,
    observation_order: &'a str,
}

impl CheckValues<'_> {
    fn valid(&self) -> bool {
        fn decimal(value: &str) -> bool {
            !value.is_empty()
                && (value == "0" || !value.starts_with('0'))
                && value.bytes().all(|digit| digit.is_ascii_digit())
                && value.parse::<u64>().is_ok()
        }

        self.kind == "check"
            && (1..=128).contains(&self.site.encode_utf16().count())
            && self.pid.is_none_or(|value| value != "0" && decimal(value))
            && [self.tid, self.seq, self.observation_order]
                .iter()
                .all(|value| *value != "0")
            && [
                self.tid,
                self.seq,
                self.ns,
                self.scope,
                self.parent,
                self.value,
                self.extra,
                self.observation_order,
            ]
            .iter()
            .all(|value| decimal(value))
    }
}

impl FailedChecks {
    pub(crate) const fn new(preview_limit: usize) -> Self {
        Self {
            state: LineState::Collecting(Vec::new()),
            preview: Vec::new(),
            later: Vec::new(),
            preview_limit,
            bytes_read: 0,
            truncated: false,
        }
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) {
        for chunk in bytes.split_inclusive(|byte| *byte == b'\n') {
            self.bytes_read = self.bytes_read.saturating_add(chunk.len());
            let ended = chunk.ends_with(b"\n");
            let part = if ended {
                &chunk[..chunk.len() - 1]
            } else {
                chunk
            };
            match &mut self.state {
                LineState::Collecting(line) if !line.is_empty() || part.starts_with(b"{") => {
                    self.keep(part);
                }
                LineState::Collecting(_) if !part.is_empty() => {
                    self.state = LineState::Skipping;
                }
                LineState::Collecting(_) | LineState::Skipping => {}
            }
            if ended {
                if let LineState::Collecting(line) = &mut self.state
                    && line.starts_with(CHECK_PREFIX)
                {
                    let completed = std::mem::take(line);
                    self.finish_line(&completed);
                }
                self.reset_line();
            }
        }
    }

    pub(crate) fn salvage(&mut self, record: &[u8]) {
        // A missing slot must not join fragments from unrelated records
        self.reset_line();
        self.bytes_read = self.bytes_read.max(self.preview_limit.saturating_add(1));
        self.truncated = true;
        if record.ends_with(b"\n") {
            self.push(record);
        }
        self.reset_line();
    }

    fn reset_line(&mut self) {
        match &mut self.state {
            LineState::Collecting(line) => line.clear(),
            LineState::Skipping => self.state = LineState::Collecting(Vec::new()),
        }
    }

    fn keep(&mut self, part: &[u8]) {
        let LineState::Collecting(line) = &mut self.state else {
            return;
        };
        let remaining = LINE_LIMIT - line.len();
        let overflowed = part.len() > remaining;
        let count = part.len().min(remaining);
        line.extend_from_slice(&part[..count]);
        if line.len() >= CHECK_PREFIX.len() && !line.starts_with(CHECK_PREFIX) {
            self.state = LineState::Skipping;
        } else if overflowed {
            self.state = LineState::Skipping;
            self.truncated = true;
        }
    }

    fn finish_line(&mut self, line: &[u8]) {
        let Ok(values) = serde_json::from_slice::<CheckValues<'_>>(line) else {
            self.truncated = true;
            return;
        };
        if !values.valid() {
            self.truncated = true;
            return;
        }
        if values.value == values.extra {
            return;
        }
        let records = if self.bytes_read <= self.preview_limit {
            &mut self.preview
        } else {
            &mut self.later
        };
        if records.len() == CHECK_LIMIT {
            self.truncated = true;
        } else {
            let mut record = Vec::with_capacity(line.len() + 1);
            record.extend_from_slice(line);
            record.push(b'\n');
            records.push(record);
        }
    }

    pub(crate) fn finish(self, incomplete: bool) -> (Vec<u8>, bool) {
        // Checks after the preview cannot be recovered from the indexed replay
        let preview_count = CHECK_LIMIT.saturating_sub(self.later.len());
        let partial = matches!(
            &self.state,
            LineState::Collecting(line)
                if !line.is_empty()
                    && (line.starts_with(CHECK_PREFIX) || CHECK_PREFIX.starts_with(line))
        );
        let truncated =
            self.truncated || incomplete || partial || self.preview.len() > preview_count;
        let records = self
            .preview
            .into_iter()
            .take(preview_count)
            .chain(self.later)
            .flatten()
            .collect();
        (records, truncated)
    }
}
