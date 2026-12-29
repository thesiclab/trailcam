//! Native audio: speaker playback and system-output recording.
//!
//! napi-free by design; `omp-natives` wraps these types in thin adapters.
//! - [`audio`]: streaming playback on the default speaker, over the in-house OS
//!   backends in `device`. The addon's `AudioPlayback` class.
//! - [`loopback`]: bounded recording of the system output, for screen control.

pub mod audio;
mod device;
pub mod loopback;

/// Engine-level result: a human-readable failure message the N-API layer maps
/// to a JS error verbatim.
pub type VoiceResult<T> = std::result::Result<T, String>;
