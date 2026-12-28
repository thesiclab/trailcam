//! Stub backend for platforms without a native audio implementation.

use super::{DeviceConfig, PlaybackFill};
use crate::VoiceResult;

pub struct Device;

impl Device {
	pub fn start(_config: DeviceConfig, _fill: PlaybackFill) -> VoiceResult<Self> {
		Err("Native audio is not supported on this platform".to_owned())
	}

	pub fn stop(&mut self) -> VoiceResult<()> {
		Ok(())
	}
}
