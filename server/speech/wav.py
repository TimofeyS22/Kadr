"""Read the canonical WAV format emitted by the editor's PCM encoder."""
import struct

SAMPLE_RATE = 16000
MAX_SECONDS = 600
HEADER_BYTES = 44
MAX_BYTES = HEADER_BYTES + SAMPLE_RATE * MAX_SECONDS * 2


def validate_wav(source):
    source.seek(0, 2)
    size = source.tell()
    source.seek(0)
    if size <= HEADER_BYTES or size > MAX_BYTES or size % 2:
        raise ValueError("Invalid WAV length")
    riff, riff_size, wave_fmt, fmt_size, *fmt, data, data_size = struct.unpack(
        "<4sI8sIHHIIHH4sI", source.read(HEADER_BYTES)
    )
    if (
        riff != b"RIFF"
        or riff_size != size - 8
        or wave_fmt != b"WAVEfmt "
        or fmt_size != 16
        or fmt != [1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16]
        or data != b"data"
        or data_size != size - HEADER_BYTES
    ):
        raise ValueError("Expected 16 kHz mono PCM16 WAV")
    return data_size // 2
