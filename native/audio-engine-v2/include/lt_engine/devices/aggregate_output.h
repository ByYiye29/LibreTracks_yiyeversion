#pragma once

// ---------------------------------------------------------------------------
// aggregate_output — "Salida personalizada": up to four audio devices driven
// as ONE virtual output, inside LibreTracks.
//
// macOS can build an aggregate device in the OS; Windows cannot. So the engine
// does it itself, the same way on every desktop platform:
//
//   * The first device is the CLOCK MASTER. Its callback is the one that
//     renders the engine (the mixer sees one wide output: the master's
//     channels followed by every other device's channels).
//   * Every other device gets its channels through a lock-free ring buffer and
//     plays them from its own callback, resampling a tiny bit faster or slower
//     so its fill level stays on target. That is the drift correction: two
//     crystals never run at exactly the same rate, and without it the ring
//     would empty (clicks) or overflow (growing delay) within minutes.
//   * Paths with less latency are delayed to match the slowest one, so a
//     kick on device 1 and its click on device 3 still leave together.
//
// Everything here is JUCE-free and realtime-safe after construction, so it is
// unit-tested without hardware. audio_device_manager.cpp owns the devices.
// ---------------------------------------------------------------------------

#include <lt_engine/devices/audio_device_manager.h>

#include <atomic>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace lt::aggregate {

// Backend token of an aggregate device id:
//   "LibreTracks Aggregate::<id 1>||<id 2>||..."
// The first id is the clock master. Each id is an ordinary "backend::name".
inline constexpr const char* kBackend = "LibreTracks Aggregate";
inline constexpr const char* kIdPrefix = "LibreTracks Aggregate::";
inline constexpr const char* kIdSeparator = "||";
inline constexpr int kMaxDevices = 4;
inline constexpr int kMaxVirtualChannels = 64;

bool is_aggregate_id(const std::string& device_id);
// The member ids, master first. Empty when `device_id` is not an aggregate
// id; duplicates and blanks are dropped and the list is capped at kMaxDevices.
std::vector<std::string> parse_id(const std::string& device_id);
std::string make_id(const std::vector<std::string>& member_ids);

// Split the virtual (combined) active channels over the member devices.
// `counts[k]` = outputs of device k; device k owns virtual channels
// [offset_k, offset_k + counts[k]). The result holds, per device, its PHYSICAL
// channel indices in ascending order. Channels past kMaxVirtualChannels or past
// the last device are dropped. An empty request means stereo on the master.
std::vector<std::vector<int>> partition_channels(const std::vector<int>& counts,
                                                 const std::vector<int>& virtual_active);

// First virtual channel of every device.
std::vector<int> channel_offsets(const std::vector<int>& counts);

// ---------------------------------------------------------------------------
// FrameRing — single-producer / single-consumer ring of interleaved frames.
// ---------------------------------------------------------------------------
class FrameRing {
public:
    FrameRing(int channels, int capacity_frames);

    int channels() const noexcept { return channels_; }
    int capacity() const noexcept { return capacity_; }
    // Frames ready to read (consumer side; also a fair estimate elsewhere).
    int available() const noexcept;

    // Producer: append up to `frames` frames taken from planar `src`
    // (`src[c]` may be null = silence). Returns how many fit.
    int write(const float* const* src, int frames) noexcept;
    // Producer: append `frames` frames of silence (used to pre-fill a delay).
    int write_silence(int frames) noexcept;
    // Consumer: copy one frame into `dst[channels]`. False when empty.
    bool read_frame(float* dst) noexcept;
    // Consumer: discard frames so only `keep` remain.
    void drop_to(int keep) noexcept;

private:
    int channels_;
    int capacity_;  // power of two
    std::vector<float> data_;
    std::atomic<std::uint64_t> write_pos_{0};
    std::atomic<std::uint64_t> read_pos_{0};
};

// ---------------------------------------------------------------------------
// DriftReader — the consumer side of one secondary device: reads the ring at
// `source_rate / device_rate` source frames per output frame, nudged by a PI
// controller that keeps the ring at `target_fill` frames. Cubic (Hermite)
// interpolation.
// ---------------------------------------------------------------------------
class DriftReader {
public:
    DriftReader(FrameRing* ring, double source_rate, double device_rate, int target_fill);

    // Render `frames` frames into planar `out[0..channels)`. Channels beyond
    // the ring's are zeroed. Realtime-safe.
    void render(float* const* out, int channels, int frames) noexcept;

    int target_fill() const noexcept { return target_fill_; }
    // Current speed correction (1.0 = none). For diagnostics and tests.
    double correction() const noexcept { return correction_.load(std::memory_order_relaxed); }
    int underruns() const noexcept { return underruns_.load(std::memory_order_relaxed); }

private:
    bool pull() noexcept;
    void update_correction() noexcept;

    FrameRing* ring_;
    int channels_;
    double nominal_step_;
    int target_fill_;
    bool primed_ = false;
    double frac_ = 0.0;
    double filtered_error_ = 0.0;
    double integral_ = 0.0;
    std::atomic<double> correction_{1.0};
    std::atomic<int> underruns_{0};
    // h_[k * channels + c], k = 0..3 (oldest..newest)
    std::vector<float> h_;
    std::vector<float> scratch_;
};

// ---------------------------------------------------------------------------
// Renderer — wraps the engine's render callback for the master device.
//
// The master's audio callback calls render() with ITS active channels. This
// renders the whole virtual layout into a scratch buffer, hands the master's
// share to the hardware (through an optional alignment delay) and pushes every
// secondary device's share into its ring.
// ---------------------------------------------------------------------------
class Renderer final : public AudioRenderCallback {
public:
    struct Member {
        // Virtual channel index of each channel this device plays, ascending.
        std::vector<int> virtual_channels;
        // Ring feeding the device (null for the master, or a device that
        // failed to open: its share is rendered and dropped).
        FrameRing* ring = nullptr;
    };

    // `members[0]` is the master. `master_delay_frames` aligns the master with
    // the slower paths. `max_block_frames` sizes the scratch buffers; bigger
    // blocks are processed in slices.
    Renderer(AudioRenderCallback* inner,
             std::vector<Member> members,
             int master_delay_frames,
             int max_block_frames);

    void set_active_output_channels(const std::vector<int>& master_physical) noexcept override;
    void set_block_host_time_ns(std::uint64_t host_time_ns) noexcept override;
    void render(float** output_channels, int num_channels, int num_frames,
                double sample_rate) noexcept override;

    int virtual_channel_count() const noexcept { return total_slots_; }

private:
    void render_slice(float** out, int master_slots, int frames, double sample_rate) noexcept;

    AudioRenderCallback* inner_;
    std::vector<Member> members_;
    int total_slots_ = 0;
    int max_block_;
    std::vector<std::vector<float>> scratch_;
    std::vector<float*> slot_ptrs_;
    std::vector<float*> out_slice_;
    // Master alignment delay (per master slot, circular).
    int delay_ = 0;
    int delay_len_ = 0;
    int delay_pos_ = 0;
    std::vector<std::vector<float>> delay_lines_;
};

// Latency alignment. `path_latency[k]` = frames (at the master rate) from the
// render to the speaker of device k, ring included for the secondaries.
// Returns how many frames to ADD to each path so all match the slowest one.
std::vector<int> alignment_delays(const std::vector<int>& path_latency);

// Ring target for a secondary: enough to ride out both callbacks' block sizes
// and scheduling jitter, in master frames.
int ring_target_frames(int master_block, int device_block, double device_to_master_ratio);

} // namespace lt::aggregate
