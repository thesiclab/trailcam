//! Streaming speaker playback.
//!
//! The per-platform backends in [`crate::device`] own device access, format
//! conversion, channel mixing, and resampling. The engine exposes one stable
//! mono `f32` contract, which the N-API class in omp-natives adapts to
//! TypeScript.
//!
//! [`PlaybackStream::start`] opens the default speaker and accepts PCM
//! through [`PlaybackStream::write`].

use std::sync::{
	Arc,
	atomic::{AtomicBool, AtomicU32, Ordering},
};

use flume::TryRecvError;
use tokio::sync::Notify;

use crate::{
	VoiceResult,
	device::{DeviceConfig, PlaybackDevice, playback_drain_periods},
};

// PulseAudio TCP playback stutters with a 20 ms target buffer; 50 ms absorbs
// transport jitter while preserving interactive latency.
#[cfg(target_os = "linux")]
const PLAYBACK_PERIOD_MS: u32 = 50;
#[cfg(not(target_os = "linux"))]
const PLAYBACK_PERIOD_MS: u32 = 20;
// Backends queue up to `device::playback_drain_periods` periods (three for
// AudioQueue buffers/WASAPI padding; PulseAudio scales this with the widened
// remote/`PULSE_LATENCY_MSEC` backlog — see that function). Draining needs
// that many silence periods COMMITTED to the OS behind the tail: once the
// last is accepted into the backend's FIFO, everything ahead of it has
// played. The callback that marks drained races teardown — on Linux the
// delivery gate may cancel that callback's own write after `wait_for_drain`
// wakes — so count one extra empty callback: the racy, possibly-uncommitted
// write is always the last one, which is margin rather than accounted flush.
const PLAYBACK_DRAIN_MARGIN_CALLBACKS: usize = 1;
// Output ramps to silence over this long when the queue runs dry and back
// up when audio resumes, so a producer stall is a soft dropout instead of a
// waveform step (a click). Short enough to stay inaudible as a fade.
const PLAYBACK_FADE_MS: usize = 5;

/// Shared render-time state for one playback device: gain, drain, stop.
///
/// Held as an `Arc` by both the stream and its N-API wrapper so
/// [`PlaybackState::wait_for_drain`] can outlive the stream lock.
pub struct PlaybackState {
	gain_bits: AtomicU32,
	drained:   AtomicBool,
	stopped:   AtomicBool,
	notify:    Notify,
}

impl PlaybackState {
	fn new() -> Self {
		Self {
			gain_bits: AtomicU32::new(1.0f32.to_bits()),
			drained:   AtomicBool::new(false),
			stopped:   AtomicBool::new(false),
			notify:    Notify::new(),
		}
	}

	fn gain(&self) -> f32 {
		f32::from_bits(self.gain_bits.load(Ordering::Acquire))
	}

	fn set_gain(&self, gain: f32) {
		self.gain_bits.store(gain.to_bits(), Ordering::Release);
	}

	fn mark_drained(&self) {
		if !self.drained.swap(true, Ordering::AcqRel) {
			self.notify.notify_waiters();
		}
	}

	fn mark_stopped(&self) {
		self.stopped.store(true, Ordering::Release);
		self.notify.notify_waiters();
	}

	/// Resolve once every queued sample reached the speaker (or the stream
	/// stopped). Used by the N-API `AudioPlayback.end()` graceful-close path.
	pub async fn wait_for_drain(&self) {
		loop {
			let notified = self.notify.notified();
			if self.drained.load(Ordering::Acquire) || self.stopped.load(Ordering::Acquire) {
				return;
			}
			notified.await;
		}
	}
}

/// Running mono playback stream on the default speaker.
pub struct PlaybackStream {
	device: Option<PlaybackDevice>,
	input:  Option<flume::Sender<Vec<f32>>>,
	state:  Arc<PlaybackState>,
}

impl PlaybackStream {
	/// Open and start the default speaker at the requested logical sample rate.
	///
	/// Samples play as soon as they are queued. Output fades out when the queue
	/// runs dry and fades back in when audio resumes.
	pub fn start(sample_rate: u32) -> VoiceResult<Self> {
		let sample_rate = audio_sample_rate(sample_rate)?;
		let state = Arc::new(PlaybackState::new());
		let (input, rx) = flume::unbounded::<Vec<f32>>();
		let config = DeviceConfig { sample_rate, period_ms: PLAYBACK_PERIOD_MS };
		let mut renderer = Renderer::new(
			rx,
			Arc::clone(&state),
			(playback_drain_periods(config) as usize) + PLAYBACK_DRAIN_MARGIN_CALLBACKS,
			sample_rate as usize * PLAYBACK_FADE_MS / 1000,
		);
		let device = PlaybackDevice::start(config, Box::new(move |output| renderer.fill(output)))
			.map_err(|error| format!("Failed to open the default speaker: {error}"))?;

		Ok(Self { device: Some(device), input: Some(input), state })
	}

	/// Queue mono floating-point samples without blocking the caller.
	pub fn write(&self, samples: &[f32]) -> VoiceResult<()> {
		let closed = || "Native audio playback is closed".to_owned();
		let input = self.input.as_ref().ok_or_else(closed)?;
		if samples.is_empty() {
			return Ok(());
		}
		if self.state.stopped.load(Ordering::Acquire) {
			return Err(closed());
		}
		input.send(samples.to_vec()).map_err(|_| closed())
	}

	/// Shared render-time state, cloned out so callers can await drain after
	/// releasing the stream lock.
	pub fn state(&self) -> Arc<PlaybackState> {
		Arc::clone(&self.state)
	}

	/// Close the producer side so the render callback can detect drain.
	pub fn finish_input(&mut self) {
		self.input.take();
	}

	/// Scale audio at render time so gain changes affect already queued
	/// samples. Rejects non-finite gains; negative gains clamp to silence.
	pub fn set_gain(&self, gain: f32) -> VoiceResult<()> {
		if !gain.is_finite() {
			return Err("Audio playback gain must be finite".to_owned());
		}
		self.state.set_gain(gain.max(0.0));
		Ok(())
	}

	/// Stop playback immediately and release the default speaker.
	pub fn stop(&mut self) -> VoiceResult<()> {
		self.input.take();
		self.state.mark_stopped();
		let Some(mut device) = self.device.take() else {
			return Ok(());
		};
		device.stop()
	}
}

impl Drop for PlaybackStream {
	fn drop(&mut self) {
		let _ = self.stop();
	}
}

/// Bounds the logical rate to what OS converters accept before device open.
fn audio_sample_rate(sample_rate: u32) -> VoiceResult<u32> {
	if !(8_000..=384_000).contains(&sample_rate) {
		return Err(format!("Unsupported audio sample rate {sample_rate}"));
	}
	Ok(sample_rate)
}

/// Render-thread side of a [`PlaybackStream`]: moves queued chunks into
/// device buffers, ramps the edges of every gap, and detects drain.
///
/// Travels inside the device fill callback; dropping it (worker exit on
/// device loss, stop) marks the stream stopped so `wait_for_drain` waiters
/// wake instead of outliving the render path.
struct Renderer {
	rx:              flume::Receiver<Vec<f32>>,
	state:           Arc<PlaybackState>,
	current:         Vec<f32>,
	cursor:          usize,
	empty_callbacks: usize,
	drain_callbacks: usize,
	/// Ramp length in samples for both gap edges; zero disables ramping.
	fade:            usize,
	/// Queued audio reached the previous output sample.
	sounding:        bool,
	/// Last sample handed to the device, where a fade-out starts from.
	last:            f32,
	/// Samples of fade-in already applied since audio resumed.
	fade_in:         usize,
	/// Level the running fade-out decays from, and samples it has left.
	tail_level:      f32,
	tail_left:       usize,
}

impl Renderer {
	const fn new(
		rx: flume::Receiver<Vec<f32>>,
		state: Arc<PlaybackState>,
		drain_callbacks: usize,
		fade: usize,
	) -> Self {
		Self {
			rx,
			state,
			current: Vec::new(),
			cursor: 0,
			empty_callbacks: 0,
			drain_callbacks,
			fade,
			sounding: false,
			last: 0.0,
			fade_in: 0,
			tail_level: 0.0,
			tail_left: 0,
		}
	}

	/// Fill one device buffer, fading to silence when the queue runs dry.
	fn fill(&mut self, output: &mut [f32]) {
		output.fill(0.0);
		if output.is_empty() || self.state.stopped.load(Ordering::Acquire) {
			return;
		}
		let written = self.play(output);
		if written < output.len() {
			if self.sounding {
				// Audio stopped mid-waveform: decay from the last emitted sample
				// instead of stepping to zero.
				self.sounding = false;
				self.tail_level = if written > 0 {
					output[written - 1]
				} else {
					self.last
				};
				self.tail_left = self.fade;
			}
			for sample in &mut output[written..] {
				if self.tail_left == 0 {
					break;
				}
				self.tail_left -= 1;
				*sample = self.tail_level * self.tail_left as f32 / self.fade as f32;
			}
		}
		self.last = output[output.len() - 1];
	}

	/// Copy queued audio into the front of `output`; returns how many
	/// samples it wrote before the queue ran dry.
	fn play(&mut self, output: &mut [f32]) -> usize {
		let mut output_offset = 0;
		let gain = self.state.gain();
		while output_offset < output.len() {
			if self.cursor == self.current.len() {
				match self.rx.try_recv() {
					Ok(next) => {
						self.current = next;
						self.cursor = 0;
						self.empty_callbacks = 0;
						continue;
					},
					Err(TryRecvError::Empty) => {
						self.empty_callbacks = 0;
						break;
					},
					Err(TryRecvError::Disconnected) => {
						self.empty_callbacks += 1;
						if self.empty_callbacks >= self.drain_callbacks {
							self.state.mark_drained();
						}
						break;
					},
				}
			}

			let count = (self.current.len() - self.cursor).min(output.len() - output_offset);
			let source = &self.current[self.cursor..self.cursor + count];
			let destination = &mut output[output_offset..output_offset + count];
			if gain == 1.0 {
				destination.copy_from_slice(source);
			} else {
				for (destination, source) in destination.iter_mut().zip(source) {
					*destination = *source * gain;
				}
			}
			if !self.sounding {
				self.sounding = true;
				self.fade_in = 0;
			}
			self.ramp(destination);
			self.cursor += count;
			output_offset += count;
		}
		output_offset
	}

	/// Fade freshly resumed audio in and mix any still-running fade-out over
	/// it, so a short gap neither steps up nor drops the old tail abruptly.
	fn ramp(&mut self, audio: &mut [f32]) {
		for sample in audio {
			if self.fade_in >= self.fade && self.tail_left == 0 {
				return;
			}
			if self.fade_in < self.fade {
				self.fade_in += 1;
				*sample *= self.fade_in as f32 / self.fade as f32;
			}
			if self.tail_left > 0 {
				self.tail_left -= 1;
				*sample += self.tail_level * self.tail_left as f32 / self.fade as f32;
			}
		}
	}
}

impl Drop for Renderer {
	fn drop(&mut self) {
		self.state.mark_stopped();
	}
}

#[cfg(test)]
mod tests {
	use std::env;

	use super::*;

	// Base three-period assumption (`PULSE_BACKLOG_PERIODS` on Linux; fixed
	// for other backends) plus the one callback of teardown-race margin
	// (`PLAYBACK_DRAIN_MARGIN_CALLBACKS`) — what every backend uses for a
	// period-sized local target.
	const LOCAL_DRAIN_CALLBACKS: usize = 3 + PLAYBACK_DRAIN_MARGIN_CALLBACKS;

	/// Renderer plus its input; `fade` zero keeps sample values exact for
	/// tests that assert queue mechanics.
	fn renderer(drain_callbacks: usize, fade: usize) -> (flume::Sender<Vec<f32>>, Renderer) {
		let (input, rx) = flume::unbounded();
		(input, Renderer::new(rx, Arc::new(PlaybackState::new()), drain_callbacks, fade))
	}

	#[test]
	fn playback_preserves_chunk_order_and_applies_render_gain() {
		let (input, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, 0);
		renderer.state.set_gain(0.5);
		input.send(vec![1.0, -1.0]).expect("stream is open");
		input.send(vec![0.5, -0.5]).expect("stream is open");
		drop(input);
		let mut output = [9.0; 5];

		renderer.fill(&mut output);

		assert_eq!(output, [0.5, -0.5, 0.25, -0.25, 0.0]);
		assert!(!renderer.state.drained.load(Ordering::Acquire));
		let mut silence = [1.0; 2];
		while renderer.empty_callbacks < LOCAL_DRAIN_CALLBACKS {
			silence.fill(1.0);
			renderer.fill(&mut silence);
			assert_eq!(silence, [0.0, 0.0]);
			assert_eq!(
				renderer.state.drained.load(Ordering::Acquire),
				renderer.empty_callbacks >= LOCAL_DRAIN_CALLBACKS
			);
		}
	}

	/// Regression guard: a widened playback backlog (remote `PULSE_SERVER` or
	/// `PULSE_LATENCY_MSEC`) must not be declared drained after only the
	/// local three-period margin — queued audio would still be flushing to
	/// the speaker and `AudioPlayback.end()` would clip it. Draining must
	/// wait out the full widened `drain_callbacks` count.
	#[test]
	fn widened_backlog_is_not_drained_within_local_margin() {
		let widened_drain_callbacks = LOCAL_DRAIN_CALLBACKS * 4;
		let (input, mut renderer) = renderer(widened_drain_callbacks, 0);
		drop(input);
		let mut output = [0.0; 2];

		for _ in 0..LOCAL_DRAIN_CALLBACKS {
			renderer.fill(&mut output);
		}
		assert!(
			!renderer.state.drained.load(Ordering::Acquire),
			"drained after only the local margin despite a widened backlog"
		);

		while renderer.empty_callbacks < widened_drain_callbacks {
			renderer.fill(&mut output);
		}
		assert!(renderer.state.drained.load(Ordering::Acquire));
	}

	/// Regression guard for #17295: a producer stall mid-waveform must fade to
	/// silence and back instead of stepping the waveform (heard as a click).
	#[test]
	fn underrun_ramps_waveform_instead_of_stepping() {
		const SAMPLE_RATE: usize = 48_000;
		const FRAME: usize = SAMPLE_RATE / 50;
		const AMPLITUDE: f32 = 0.5;
		const HZ: f32 = 440.0;
		// Largest step the tone itself takes between adjacent samples.
		let natural = AMPLITUDE * std::f32::consts::TAU * HZ / SAMPLE_RATE as f32;
		let fade = SAMPLE_RATE * PLAYBACK_FADE_MS / 1000;
		// macOS/Windows (stall lands on a callback boundary) and Linux (stall
		// lands mid-callback).
		for period in [FRAME, 2_400] {
			let (input, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, fade);
			let mut sent = 0;
			let mut played = Vec::new();
			let mut output = vec![0.0; period];
			for callback in 0..20 {
				// One 20 ms frame stays ahead of the device; frames 6-10 stall
				// for 100 ms, so audio stops and resumes mid-cycle.
				while sent <= (callback + 1) * period / FRAME {
					if !(6..11).contains(&sent) {
						let samples: Vec<f32> = (sent * FRAME..(sent + 1) * FRAME)
							.map(|sample| {
								let phase = std::f32::consts::TAU * HZ * sample as f32 / SAMPLE_RATE as f32;
								AMPLITUDE * phase.sin()
							})
							.collect();
						input.send(samples).expect("stream is open");
					}
					sent += 1;
				}
				renderer.fill(&mut output);
				played.extend_from_slice(&output);
			}

			let first = played
				.iter()
				.position(|sample| *sample != 0.0)
				.expect("audio plays");
			let last = played
				.iter()
				.rposition(|sample| *sample != 0.0)
				.expect("audio plays");
			let silent = played[first..last]
				.iter()
				.filter(|sample| **sample == 0.0)
				.count();
			assert!(silent >= FRAME, "stall never underran (period {period})");
			let step = played
				.windows(2)
				.map(|pair| (pair[1] - pair[0]).abs())
				.fold(0.0, f32::max);
			assert!(
				step <= natural * 1.5,
				"waveform stepped by {step}, tone steps at most {natural} (period {period})"
			);
		}
	}

	#[test]
	fn opt_in_default_playback_initializes_and_stops() {
		if env::var_os("OMP_NATIVE_AUDIO_PLAYBACK_TEST").is_none() {
			return;
		}

		let mut stream = PlaybackStream::start(16_000).expect("default playback device starts");
		stream.stop().expect("default playback device stops");
	}
}
