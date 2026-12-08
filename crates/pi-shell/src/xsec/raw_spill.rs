//! Raw output spill: the bytes a run writes to its output pipe, copied before
//! they are decoded or sanitized, so the exact output survives for later
//! verification.
//!
//! The file is created with mode 0600 and never replaces an existing file. A
//! missing parent directory is created with mode 0700; an existing one is left
//! alone. On Windows only the default ACL of the directory applies; the mode
//! bits are unix-only.
//! Bytes are hashed as they are written; the report carries the sha256 of the
//! bytes that were kept, not of the whole output when the cap cut it short.

use std::{
	fs::{self, File, OpenOptions},
	io::{self, Write as _},
	path::{Path, PathBuf},
	sync::Arc,
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

/// Where a run's raw output goes and how much of it is kept.
#[derive(Debug, Clone)]
pub struct RawSpillOptions {
	/// File to create. It must not exist yet.
	pub path:      PathBuf,
	/// Bytes kept. Output past this is dropped and the report says so.
	pub max_bytes: u64,
}

/// What a spill holds once its run has ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawSpillReport {
	/// The file the bytes went to.
	pub path:      String,
	/// Bytes written to the file.
	pub bytes:     u64,
	/// sha256 of the bytes written to the file, lowercase hex.
	pub sha256:    String,
	/// Output past the cap was dropped.
	pub truncated: bool,
	/// The output pipe reached end-of-file and nothing was dropped, lost or
	/// cut short: the file holds the whole output of the run.
	pub complete:  bool,
	/// Why writing stopped early (the file could not be created or written).
	pub error:     Option<String>,
}

/// One run's raw output file, shared by the readers of every command in the
/// run. Readers call [`RawSpill::write`] with each pipe read, before any
/// decoding.
pub struct RawSpill {
	path:      String,
	max_bytes: u64,
	/// This spill created the file, so [`RawSpill::discard`] may delete it.
	created:   bool,
	state:     Mutex<State>,
}

struct State {
	file:      Option<File>,
	hasher:    Sha256,
	bytes:     u64,
	truncated: bool,
	/// A reader ended before end-of-file (cancelled, failed or cut short).
	cut:       bool,
	/// A reader reached end-of-file.
	eof:       bool,
	error:     Option<String>,
}

impl RawSpill {
	/// Creates the file, or records why it could not be created. Either way the
	/// run goes on; the failure is reported in [`RawSpillReport::error`].
	pub fn create(options: &RawSpillOptions) -> Self {
		let (file, error) = match open_new(&options.path) {
			Ok(file) => (Some(file), None),
			Err(err) => (None, Some(err.to_string())),
		};
		let created = file.is_some();
		Self {
			path: options.path.display().to_string(),
			max_bytes: options.max_bytes,
			created,
			state: Mutex::new(State {
				file,
				hasher: Sha256::new(),
				bytes: 0,
				truncated: false,
				cut: false,
				eof: false,
				error,
			}),
		}
	}

	/// Appends bytes exactly as the pipe delivered them. Past the cap the rest
	/// is dropped and the file is closed.
	pub fn write(&self, chunk: &[u8]) {
		let mut guard = self.state.lock();
		let state = &mut *guard;
		let Some(file) = state.file.as_mut() else {
			return;
		};
		let room = usize::try_from(self.max_bytes.saturating_sub(state.bytes)).unwrap_or(usize::MAX);
		let keep = chunk.len().min(room);
		match file.write_all(&chunk[..keep]) {
			Ok(()) => {
				state.hasher.update(&chunk[..keep]);
				state.bytes += keep as u64;
			},
			Err(err) => state.error = Some(err.to_string()),
		}
		if state.error.is_some() || keep < chunk.len() {
			if keep < chunk.len() {
				state.truncated = true;
			}
			state.file = None;
		}
	}

	/// Records how one reader ended: `eof` when its pipe reached end-of-file.
	pub fn reader_done(&self, eof: bool) {
		let mut state = self.state.lock();
		if eof {
			state.eof = true;
		} else {
			state.cut = true;
		}
	}

	/// Records that the command was cancelled or timed out. Its output is
	/// incomplete even when the pipe reached end-of-file after the kill.
	pub fn mark_stopped(&self) {
		self.state.lock().cut = true;
	}

	/// Deletes the file when this spill created it, for a run that ends without
	/// a report. A file that was never created is left alone.
	pub fn discard(&self) {
		self.state.lock().file = None;
		if self.created {
			let _ = fs::remove_file(&self.path);
		}
	}

	/// Closes the file and reports what it holds. Call once the run's readers
	/// have finished.
	pub fn report(&self) -> RawSpillReport {
		let mut guard = self.state.lock();
		let state = &mut *guard;
		state.file = None;
		let sha256: String = state
			.hasher
			.clone()
			.finalize()
			.iter()
			.map(|byte| format!("{byte:02x}"))
			.collect();
		RawSpillReport {
			path: self.path.clone(),
			bytes: state.bytes,
			sha256,
			truncated: state.truncated,
			complete: state.eof && !state.cut && !state.truncated && state.error.is_none(),
			error: state.error.clone(),
		}
	}
}

/// Opens a new spill file. A missing parent directory is created once, with
/// mode 0700; a file that already exists is never replaced.
fn open_new(path: &Path) -> io::Result<File> {
	match open_file(path) {
		Err(err) if err.kind() == io::ErrorKind::NotFound => {
			if let Some(parent) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
				create_private_dir(parent)?;
			}
			open_file(path)
		},
		result => result,
	}
}

fn open_file(path: &Path) -> io::Result<File> {
	let mut open = OpenOptions::new();
	open.write(true).create_new(true);
	#[cfg(unix)]
	{
		use std::os::unix::fs::OpenOptionsExt as _;
		open.mode(0o600);
	}
	open.open(path)
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
	#[cfg(unix)]
	let builder = {
		use std::os::unix::fs::DirBuilderExt as _;
		let mut builder = fs::DirBuilder::new();
		builder.mode(0o700);
		builder
	};
	#[cfg(not(unix))]
	let builder = fs::DirBuilder::new();
	match builder.create(dir) {
		Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(()),
		result => result,
	}
}

/// One reader's share of a [`RawSpill`]. Dropping it records how the reader
/// ended: a reader that reached end-of-file completes the spill, any other
/// exit (cancel, failure, cut short) leaves the spill incomplete.
pub struct RawSpillReader {
	spill: Option<Arc<RawSpill>>,
	eof:   bool,
}

impl RawSpillReader {
	/// Starts a reader of `spill`; `None` makes every call a no-op.
	pub fn new(spill: Option<Arc<RawSpill>>) -> Self {
		Self { spill, eof: false }
	}

	/// Appends bytes the reader took from its pipe.
	pub fn write(&self, chunk: &[u8]) {
		if let Some(spill) = &self.spill {
			spill.write(chunk);
		}
	}

	/// Marks that the pipe reached end-of-file.
	pub fn mark_eof(&mut self) {
		self.eof = true;
	}
}

impl Drop for RawSpillReader {
	fn drop(&mut self) {
		if let Some(spill) = &self.spill {
			spill.reader_done(self.eof);
		}
	}
}
