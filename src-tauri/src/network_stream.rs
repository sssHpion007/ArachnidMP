use rodio::source::SeekError;
use rodio::Source;
use std::collections::VecDeque;
use std::io::{self, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use symphonia::core::audio::{AudioBufferRef, SampleBuffer};
use symphonia::core::codecs::{Decoder as SymphoniaDecoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, FormatReader};
use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions, ReadOnlySource};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units;
use tauri::Emitter;

const PCM_QUEUE_CHUNKS: usize = 12;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_TIMEOUT: Duration = Duration::from_secs(30);

type StreamMetadataCallback = Arc<dyn Fn(String) + Send + Sync>;

struct IcyAudioReader {
    inner: Box<dyn Read + Send>,
    meta_interval: Option<usize>,
    audio_remaining: usize,
    metadata_callback: Option<StreamMetadataCallback>,
    last_stream_title: Option<String>,
}

impl IcyAudioReader {
    fn new(
        inner: Box<dyn Read + Send>,
        meta_interval: Option<usize>,
        metadata_callback: Option<StreamMetadataCallback>,
    ) -> Self {
        let audio_remaining = meta_interval.unwrap_or(usize::MAX);
        Self { inner, meta_interval, audio_remaining, metadata_callback, last_stream_title: None }
    }

    fn discard_metadata(&mut self) -> io::Result<()> {
        let mut length = [0u8; 1];
        self.inner.read_exact(&mut length)?;
        let bytes_to_read = usize::from(length[0]) * 16;
        let mut metadata = vec![0u8; bytes_to_read];
        self.inner.read_exact(&mut metadata)?;
        if let Some(title) = parse_icy_stream_title(&metadata) {
            if self.last_stream_title.as_ref() != Some(&title) {
                self.last_stream_title = Some(title.clone());
                if let Some(callback) = &self.metadata_callback {
                    callback(title);
                }
            }
        }
        self.audio_remaining = self.meta_interval.unwrap_or(usize::MAX);
        Ok(())
    }
}

fn parse_icy_stream_title(metadata: &[u8]) -> Option<String> {
    let metadata = String::from_utf8_lossy(metadata);
    let lowercase = metadata.to_ascii_lowercase();
    let start = lowercase.find("streamtitle=")? + "streamtitle=".len();
    let value = metadata[start..].trim_start();
    let title = match value.chars().next()? {
        '\'' | '"' => {
            let quote = value.chars().next()?;
            let body = &value[quote.len_utf8()..];
            let end = body.find(quote).unwrap_or(body.len());
            &body[..end]
        }
        _ => value.split(';').next().unwrap_or(value),
    };
    let title = title.trim_matches('\0').trim();
    (!title.is_empty()).then(|| title.to_string())
}

impl Read for IcyAudioReader {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() { return Ok(0); }
        let Some(_) = self.meta_interval else { return self.inner.read(output); };
        let mut written = 0;
        while written < output.len() {
            if self.audio_remaining == 0 {
                if let Err(error) = self.discard_metadata() {
                    return if written > 0 { Ok(written) } else { Err(error) };
                }
                continue;
            }
            let request_len = (output.len() - written).min(self.audio_remaining);
            match self.inner.read(&mut output[written..written + request_len])? {
                0 => return Ok(written),
                count => {
                    written += count;
                    self.audio_remaining -= count;
                    if count < request_len { break; }
                }
            }
        }
        Ok(written)
    }
}

struct SynchronizedReader(Mutex<Box<dyn Read + Send>>);

impl Read for SynchronizedReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.0
            .lock()
            .map_err(|_| io::Error::new(io::ErrorKind::Other, "radio stream reader lock poisoned"))?
            .read(buffer)
    }
}

pub struct NetworkAudioSource {
    samples: VecDeque<i16>,
    receiver: Receiver<Vec<i16>>,
    sample_rate: u32,
    channels: u16,
    cancelled: Arc<AtomicBool>,
}

impl NetworkAudioSource {
    pub fn open(url: String, app: tauri::AppHandle) -> Result<Self, String> {
        let parsed = validate_url(&url)?;
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(CONNECT_TIMEOUT)
            .timeout_read(READ_TIMEOUT)
            .build();
        let response = agent
            .get(parsed)
            // Request ICY interval metadata so it can be stripped from the encoded audio bytes.
            .set("Icy-MetaData", "1")
            .set("User-Agent", "ArachnidMP/0.5 radio")
            .call()
            .map_err(|error| format!("Unable to connect to radio station: {error}"))?;

        if !(200..300).contains(&response.status()) {
            return Err(format!("Radio server returned HTTP status {}", response.status()));
        }

        let content_type = response
            .header("Content-Type")
            .unwrap_or("")
            .to_ascii_lowercase();
        let icy_meta_interval = response
            .header("icy-metaint")
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|value| (1..=16 * 1024 * 1024).contains(value));
        if content_type.contains("mpegurl") || content_type.contains("scpls") {
            return Err("This link returns another playlist, not an audio stream. Import its station entries instead.".to_string());
        }

        let response_reader: Box<dyn Read + Send> = Box::new(response.into_reader());
        let metadata_app = app.clone();
        let metadata_url = parsed.to_string();
        let metadata_callback: StreamMetadataCallback = Arc::new(move |title| {
            let _ = metadata_app.emit(
                "audio://stream-metadata",
                serde_json::json!({ "url": metadata_url.clone(), "title": title }),
            );
        });
        let audio_reader: Box<dyn Read + Send> = Box::new(IcyAudioReader::new(
            response_reader,
            icy_meta_interval,
            Some(metadata_callback),
        ));
        let source = ReadOnlySource::new(SynchronizedReader(Mutex::new(audio_reader)));
        let stream = MediaSourceStream::new(
            Box::new(source),
            MediaSourceStreamOptions::default(),
        );
        let mut hint = Hint::new();
        if content_type.contains("mpeg") || content_type.contains("mp3") {
            hint.with_extension("mp3");
        } else if content_type.contains("ogg") || content_type.contains("opus") {
            hint.with_extension("ogg");
        } else if content_type.contains("aac") || content_type.contains("aacp") {
            hint.with_extension("aac");
        }

        let probed = symphonia::default::get_probe()
            .format(
                &hint,
                stream,
                &FormatOptions {
                    enable_gapless: false,
                    ..Default::default()
                },
                &MetadataOptions::default(),
            )
            .map_err(|error| format!("Unsupported or invalid radio audio stream: {error}"))?;
        let mut format = probed.format;
        let track = format
            .default_track()
            .ok_or_else(|| "Radio stream contains no audio track".to_string())?;
        let track_id = track.id;
        let codec_params = track.codec_params.clone();
        if codec_params.codec == CODEC_TYPE_NULL {
            return Err("Radio stream uses an unsupported audio codec".to_string());
        }
        let mut decoder = symphonia::default::get_codecs()
            .make(&codec_params, &DecoderOptions::default())
            .map_err(|error| format!("Unable to initialize radio decoder: {error}"))?;

        let (sender, receiver) = sync_channel::<Vec<i16>>(PCM_QUEUE_CHUNKS);
        let first = decode_first_packet(&mut *format, &mut *decoder, track_id)?;
        let (sample_rate, channels, initial_samples) = first;
        if sender.send(initial_samples).is_err() {
            return Err("Radio playback was cancelled before it started".to_string());
        }

        let cancelled = Arc::new(AtomicBool::new(false));
        let worker_cancelled = Arc::clone(&cancelled);
        let worker_app = app.clone();
        thread::Builder::new()
            .name("arachnid-radio-decode".into())
            .spawn(move || {
                if let Err(message) = decode_remaining_packets(format, decoder, track_id, sender, worker_cancelled.clone()) {
                    if !worker_cancelled.load(Ordering::Acquire) {
                        let _ = worker_app.emit("audio://error", message);
                    }
                }
            })
            .map_err(|error| format!("Unable to start radio decoder: {error}"))?;

        Ok(Self {
            samples: VecDeque::new(),
            receiver,
            sample_rate: sample_rate.max(8_000),
            channels: channels.max(1),
            cancelled,
        })
    }
}

impl Drop for NetworkAudioSource {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

impl Iterator for NetworkAudioSource {
    type Item = i16;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(sample) = self.samples.pop_front() {
                return Some(sample);
            }
            match self.receiver.try_recv() {
                Ok(samples) => self.samples = samples.into(),
                Err(TryRecvError::Empty) => return Some(0),
                Err(TryRecvError::Disconnected) => return None,
            }
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        (0, None)
    }
}

impl Source for NetworkAudioSource {
    fn current_frame_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> u16 {
        self.channels
    }

    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn total_duration(&self) -> Option<Duration> {
        None
    }

    fn try_seek(&mut self, _position: Duration) -> Result<(), SeekError> {
        Err(SeekError::NotSupported {
            underlying_source: "live internet radio stream",
        })
    }
}

fn decode_first_packet(
    format: &mut dyn FormatReader,
    decoder: &mut dyn SymphoniaDecoder,
    track_id: u32,
) -> Result<(u32, u16, Vec<i16>), String> {
    let started = Instant::now();
    let mut decode_errors = 0;
    loop {
        if started.elapsed() > READ_TIMEOUT {
            return Err("Timed out while waiting for the first radio audio packet".to_string());
        }
        let packet = format
            .next_packet()
            .map_err(|error| format!("Radio stream ended before audio became available: {error}"))?;
        if packet.track_id() != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                let sample_rate = decoded.spec().rate;
                let channels = decoded.spec().channels.count() as u16;
                let samples = to_i16_samples(decoded);
                if samples.is_empty() {
                    continue;
                }
                return Ok((sample_rate, channels, samples));
            }
            Err(SymphoniaError::DecodeError(_)) if decode_errors < 8 => decode_errors += 1,
            Err(error) => return Err(format!("Unable to decode radio audio: {error}")),
        }
    }
}

fn decode_remaining_packets(
    mut format: Box<dyn FormatReader>,
    mut decoder: Box<dyn SymphoniaDecoder>,
    track_id: u32,
    sender: SyncSender<Vec<i16>>,
    cancelled: Arc<AtomicBool>,
) -> Result<(), String> {
    let mut decode_errors = 0;
    loop {
        if cancelled.load(Ordering::Acquire) { return Ok(()); }
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(error)) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(_) if cancelled.load(Ordering::Acquire) => return Ok(()),
            Err(error) => return Err(format!("Radio stream disconnected: {error}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                decode_errors = 0;
                let samples = to_i16_samples(decoded);
                if !samples.is_empty() && sender.send(samples).is_err() {
                    return Ok(());
                }
            }
            Err(SymphoniaError::DecodeError(_)) if decode_errors < 8 => decode_errors += 1,
            Err(error) => return Err(format!("Unable to decode radio audio: {error}")),
        }
    }
}

fn to_i16_samples(decoded: AudioBufferRef<'_>) -> Vec<i16> {
    let spec = *decoded.spec();
    let capacity = decoded.capacity() as u64;
    let mut samples = SampleBuffer::<i16>::new(units::Duration::from(capacity), spec);
    samples.copy_interleaved_ref(decoded);
    samples.samples().to_vec()
}

pub fn validate_url(url: &str) -> Result<&str, String> {
    let url = url.trim();
    if url.is_empty()
        || url.len() > 2048
        || url.chars().any(|character| character.is_control() || character.is_whitespace() || character == '\\')
    {
        return Err("Radio URL contains invalid characters".to_string());
    }
    let (scheme, remainder) = url
        .split_once("://")
        .ok_or_else(|| "Only HTTP and HTTPS radio links are supported".to_string())?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err("Only HTTP and HTTPS radio links are supported".to_string());
    }
    let authority = remainder
        .split(|character| matches!(character, '/' | '?' | '#'))
        .next()
        .unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("Radio URL must contain a host and must not contain embedded credentials".to_string());
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::{parse_icy_stream_title, validate_url, IcyAudioReader};
    use std::io::{Cursor, Read};

    #[test]
    fn strips_icy_metadata_blocks_from_stream_bytes() {
        let mut bytes = b"abcd".to_vec();
        bytes.push(1); // One 16-byte metadata block.
        bytes.extend_from_slice(b"StreamTitle='X';");
        bytes.extend_from_slice(b"efgh");
        let source: Box<dyn Read + Send> = Box::new(Cursor::new(bytes));
        let mut reader = IcyAudioReader::new(source, Some(4), None);
        let mut output = Vec::new();
        reader.read_to_end(&mut output).unwrap();
        assert_eq!(output, b"abcdefgh");
    }

    #[test]
    fn parses_stream_title_from_icy_metadata_blocks() {
        assert_eq!(
            parse_icy_stream_title(b"StreamTitle='Example Artist - Example Song';StreamUrl='';"),
            Some("Example Artist - Example Song".to_string())
        );
        assert_eq!(parse_icy_stream_title(b"StreamTitle='';"), None);
        assert_eq!(parse_icy_stream_title(b"StreamUrl='';"), None);
    }

    #[test]
    fn accepts_only_http_stream_urls_without_embedded_credentials() {
        assert_eq!(validate_url("https://radio.example/live").unwrap(), "https://radio.example/live");
        assert!(validate_url("file:///music.mp3").is_err());
        assert!(validate_url("https://user:password@radio.example/live").is_err());
        assert!(validate_url("https://radio.example/\r\nignored").is_err());
    }
}
