package vacuum

import (
	"encoding/binary"
	"fmt"

	"github.com/klauspost/compress/zstd"
)

// zstdMagic is the little-endian frame magic 0xFD2FB528 written at the start
// of every Zstandard frame.
const zstdMagic = 0xFD2FB528

// FrameRange is the half-open byte range [Start, End) of one structurally
// complete Zstandard frame inside a session log.
type FrameRange struct {
	Start int
	End   int
}

// FrameScan is the structural scan result of a concatenated Zstandard stream.
type FrameScan struct {
	// Frames lists complete frames in file order.
	Frames []FrameRange
	// TornStart is the byte offset where an incomplete final frame begins,
	// or -1 when the stream ends on a frame boundary.
	TornStart int
}

// scanZstdFrames locates complete frames without decompressing their blocks.
// It mirrors the DSH reader's structural scanner: invalid complete structure
// is an error, while EOF inside the final frame reports TornStart so callers
// can classify it as a torn tail.
func scanZstdFrames(buf []byte) (FrameScan, error) {
	result := FrameScan{TornStart: -1}
	offset := 0
	n := len(buf)

	for offset < n {
		start := offset
		if n-offset < 4 {
			result.TornStart = start
			return result, nil
		}
		if binary.LittleEndian.Uint32(buf[offset:offset+4]) != zstdMagic {
			return result, fmt.Errorf("invalid frame magic at byte %d", offset)
		}
		offset += 4

		if offset == n {
			result.TornStart = start
			return result, nil
		}
		descriptor := buf[offset]
		offset++
		if descriptor&0x18 != 0 {
			return result, fmt.Errorf("reserved frame-header bit at byte %d", offset-1)
		}

		contentSizeFlag := descriptor >> 6
		singleSegment := descriptor&0x20 != 0
		checksum := descriptor&0x04 != 0
		dictionaryFlag := descriptor & 0x03
		dictionaryBytes := int(dictionaryFlag)
		if dictionaryFlag == 3 {
			dictionaryBytes = 4
		}
		contentSizeBytes := 0
		if contentSizeFlag == 0 {
			if singleSegment {
				contentSizeBytes = 1
			}
		} else {
			contentSizeBytes = 1 << contentSizeFlag
		}
		remainingHeaderBytes := dictionaryBytes + contentSizeBytes
		if !singleSegment {
			remainingHeaderBytes++
		}
		if n-offset < remainingHeaderBytes {
			result.TornStart = start
			return result, nil
		}
		offset += remainingHeaderBytes

		torn := false
		for {
			if n-offset < 3 {
				torn = true
				break
			}
			blockHeader := uint32(buf[offset]) | uint32(buf[offset+1])<<8 | uint32(buf[offset+2])<<16
			blockHeaderPos := offset
			offset += 3
			lastBlock := blockHeader&1 != 0
			blockType := (blockHeader >> 1) & 0x03
			blockSize := int(blockHeader >> 3)
			if blockType == 0x03 {
				return result, fmt.Errorf("reserved block type at byte %d", blockHeaderPos)
			}
			payloadBytes := blockSize
			if blockType == 0x01 {
				payloadBytes = 1
			}
			if n-offset < payloadBytes {
				torn = true
				break
			}
			offset += payloadBytes
			if lastBlock {
				break
			}
		}
		if torn {
			result.TornStart = start
			return result, nil
		}

		if checksum {
			if n-offset < 4 {
				result.TornStart = start
				return result, nil
			}
			offset += 4
		}
		result.Frames = append(result.Frames, FrameRange{Start: start, End: offset})
	}

	return result, nil
}

// frameHasChecksum reports whether the frame starting at start carries the
// Zstandard content-checksum flag in its frame header descriptor.
func frameHasChecksum(buf []byte, frame FrameRange) bool {
	if frame.End-frame.Start < 5 {
		return false
	}
	return buf[frame.Start+4]&0x04 != 0
}

// newZstdDecoder builds a single-threaded decoder used for per-frame DecodeAll
// calls. A single decoder is cheap to reuse across frames of one log.
func newZstdDecoder() (*zstd.Decoder, error) {
	return zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
}

// newZstdEncoder builds a single-frame encoder that always writes the
// Zstandard content checksum, matching DSH's ZSTD_c_checksumFlag=1 frames.
func newZstdEncoder() (*zstd.Encoder, error) {
	return zstd.NewWriter(nil,
		zstd.WithEncoderConcurrency(1),
		zstd.WithEncoderCRC(true),
	)
}
