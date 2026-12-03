#include <lt_engine/devices/aggregate_output.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstring>

namespace lt::aggregate {

namespace {

int next_pow2(int value) {
    int p = 1;
    while (p < value && p < (1 << 24))
        p <<= 1;
    return p;
}

std::string trim(const std::string& s) {
    std::size_t a = 0, b = s.size();
    while (a < b && std::isspace(static_cast<unsigned char>(s[a]))) ++a;
    while (b > a && std::isspace(static_cast<unsigned char>(s[b - 1]))) --b;
    return s.substr(a, b - a);
}

} // namespace

bool is_aggregate_id(const std::string& device_id) {
    return device_id.rfind(kIdPrefix, 0) == 0;
}

std::vector<std::string> parse_id(const std::string& device_id) {
    std::vector<std::string> out;
    if (!is_aggregate_id(device_id))
        return out;
    const std::string body = device_id.substr(std::strlen(kIdPrefix));
    const std::string sep = kIdSeparator;
    std::size_t start = 0;
    while (start <= body.size()) {
        const auto pos = body.find(sep, start);
        const std::string part =
            trim(body.substr(start, pos == std::string::npos ? std::string::npos : pos - start));
        if (!part.empty() && !is_aggregate_id(part)
            && std::find(out.begin(), out.end(), part) == out.end()) {
            out.push_back(part);
            if (static_cast<int>(out.size()) == kMaxDevices)
                break;
        }
        if (pos == std::string::npos)
            break;
        start = pos + sep.size();
    }
    return out;
}

std::string make_id(const std::vector<std::string>& member_ids) {
    std::string id = kIdPrefix;
    bool first = true;
    for (const auto& member : member_ids) {
        if (!first)
            id += kIdSeparator;
        id += member;
        first = false;
    }
    return id;
}

std::vector<int> channel_offsets(const std::vector<int>& counts) {
    std::vector<int> offsets;
    offsets.reserve(counts.size());
    int at = 0;
    for (int count : counts) {
        offsets.push_back(at);
        at += std::max(0, count);
    }
    return offsets;
}

std::vector<std::vector<int>> partition_channels(const std::vector<int>& counts,
                                                 const std::vector<int>& virtual_active) {
    std::vector<std::vector<int>> out(counts.size());
    if (counts.empty())
        return out;
    const auto offsets = channel_offsets(counts);
    std::vector<int> wanted = virtual_active;
    if (wanted.empty())
        wanted = {0, 1};
    std::sort(wanted.begin(), wanted.end());
    wanted.erase(std::unique(wanted.begin(), wanted.end()), wanted.end());
    for (int v : wanted) {
        if (v < 0 || v >= kMaxVirtualChannels)
            continue;
        for (std::size_t k = 0; k < counts.size(); ++k) {
            const int lo = offsets[k];
            const int hi = lo + std::max(0, counts[k]);
            if (v >= lo && v < hi) {
                out[k].push_back(v - lo);
                break;
            }
        }
    }
    return out;
}

std::vector<int> alignment_delays(const std::vector<int>& path_latency) {
    int slowest = 0;
    for (int l : path_latency)
        slowest = std::max(slowest, std::max(0, l));
    std::vector<int> out;
    out.reserve(path_latency.size());
    for (int l : path_latency)
        out.push_back(slowest - std::max(0, l));
    return out;
}

int ring_target_frames(int master_block, int device_block, double device_to_master_ratio) {
    const int m = std::max(16, master_block);
    const int d = std::max(16, static_cast<int>(std::ceil(device_block * device_to_master_ratio)));
    return m + d + std::max(m, d) + 128;
}

// ---------------------------------------------------------------------------
// FrameRing
// ---------------------------------------------------------------------------
FrameRing::FrameRing(int channels, int capacity_frames)
    : channels_(std::max(1, channels)),
      capacity_(next_pow2(std::max(64, capacity_frames))),
      data_(static_cast<std::size_t>(channels_) * static_cast<std::size_t>(capacity_), 0.f) {}

int FrameRing::available() const noexcept {
    const auto w = write_pos_.load(std::memory_order_acquire);
    const auto r = read_pos_.load(std::memory_order_acquire);
    return static_cast<int>(w - r);
}

int FrameRing::write(const float* const* src, int frames) noexcept {
    const auto w = write_pos_.load(std::memory_order_relaxed);
    const auto r = read_pos_.load(std::memory_order_acquire);
    const int free_frames = capacity_ - static_cast<int>(w - r);
    const int n = std::max(0, std::min(frames, free_frames));
    const std::uint64_t mask = static_cast<std::uint64_t>(capacity_ - 1);
    for (int i = 0; i < n; ++i) {
        float* frame = data_.data()
            + static_cast<std::size_t>((w + static_cast<std::uint64_t>(i)) & mask) * channels_;
        for (int c = 0; c < channels_; ++c)
            frame[c] = (src != nullptr && src[c] != nullptr) ? src[c][i] : 0.f;
    }
    write_pos_.store(w + static_cast<std::uint64_t>(n), std::memory_order_release);
    return n;
}

int FrameRing::write_silence(int frames) noexcept {
    return write(nullptr, frames);
}

bool FrameRing::read_frame(float* dst) noexcept {
    const auto r = read_pos_.load(std::memory_order_relaxed);
    const auto w = write_pos_.load(std::memory_order_acquire);
    if (w == r)
        return false;
    const std::uint64_t mask = static_cast<std::uint64_t>(capacity_ - 1);
    const float* frame = data_.data() + static_cast<std::size_t>(r & mask) * channels_;
    std::memcpy(dst, frame, sizeof(float) * static_cast<std::size_t>(channels_));
    read_pos_.store(r + 1, std::memory_order_release);
    return true;
}

void FrameRing::drop_to(int keep) noexcept {
    const auto r = read_pos_.load(std::memory_order_relaxed);
    const auto w = write_pos_.load(std::memory_order_acquire);
    const int avail = static_cast<int>(w - r);
    if (avail > keep)
        read_pos_.store(r + static_cast<std::uint64_t>(avail - std::max(0, keep)),
                        std::memory_order_release);
}

// ---------------------------------------------------------------------------
// DriftReader
// ---------------------------------------------------------------------------
DriftReader::DriftReader(FrameRing* ring, double source_rate, double device_rate, int target_fill)
    : ring_(ring),
      channels_(ring ? ring->channels() : 1),
      nominal_step_((source_rate > 0 && device_rate > 0) ? source_rate / device_rate : 1.0),
      target_fill_(std::max(32, target_fill)),
      h_(static_cast<std::size_t>(channels_) * 4, 0.f),
      scratch_(static_cast<std::size_t>(channels_), 0.f) {}

bool DriftReader::pull() noexcept {
    if (!ring_->read_frame(scratch_.data()))
        return false;
    const std::size_t ch = static_cast<std::size_t>(channels_);
    std::memmove(h_.data(), h_.data() + ch, sizeof(float) * ch * 3);
    std::memcpy(h_.data() + ch * 3, scratch_.data(), sizeof(float) * ch);
    return true;
}

void DriftReader::update_correction() noexcept {
    const int fill = ring_->available();
    // Way off (a stall on either side, a long block): snap back instead of
    // slewing for minutes.
    if (fill > target_fill_ * 4 || fill > ring_->capacity() - ring_->capacity() / 8) {
        ring_->drop_to(target_fill_);
        filtered_error_ = 0.0;
        return;
    }
    const double error = (static_cast<double>(fill) - target_fill_) / target_fill_;
    filtered_error_ += 0.05 * (error - filtered_error_);
    integral_ = std::clamp(integral_ + 2e-6 * filtered_error_, -0.002, 0.002);
    const double corr = std::clamp(1.0 + 0.002 * filtered_error_ + integral_, 0.995, 1.005);
    correction_.store(corr, std::memory_order_relaxed);
}

void DriftReader::render(float* const* out, int channels, int frames) noexcept {
    for (int c = 0; c < channels; ++c)
        std::fill(out[c], out[c] + frames, 0.f);
    if (ring_ == nullptr || frames <= 0)
        return;
    if (!primed_) {
        if (ring_->available() < target_fill_)
            return;
        bool ok = true;
        for (int k = 0; k < 4 && ok; ++k)
            ok = pull();
        if (!ok)
            return;
        frac_ = 0.0;
        primed_ = true;
    }
    update_correction();
    const double step = nominal_step_ * correction_.load(std::memory_order_relaxed);
    const int used = std::min(channels, channels_);
    const std::size_t ch = static_cast<std::size_t>(channels_);
    for (int i = 0; i < frames; ++i) {
        while (frac_ >= 1.0) {
            if (!pull()) {
                // Underrun: the producer stalled. Go quiet and re-prime at the
                // target so the device comes back with its full cushion.
                primed_ = false;
                underruns_.fetch_add(1, std::memory_order_relaxed);
                return;
            }
            frac_ -= 1.0;
        }
        const float t = static_cast<float>(frac_);
        for (int c = 0; c < used; ++c) {
            const float y0 = h_[c];
            const float y1 = h_[ch + c];
            const float y2 = h_[ch * 2 + c];
            const float y3 = h_[ch * 3 + c];
            // Catmull-Rom between y1 and y2.
            const float a = -0.5f * y0 + 1.5f * y1 - 1.5f * y2 + 0.5f * y3;
            const float b = y0 - 2.5f * y1 + 2.f * y2 - 0.5f * y3;
            const float cc = -0.5f * y0 + 0.5f * y2;
            out[c][i] = ((a * t + b) * t + cc) * t + y1;
        }
        frac_ += step;
    }
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------
Renderer::Renderer(AudioRenderCallback* inner,
                   std::vector<Member> members,
                   int master_delay_frames,
                   int max_block_frames)
    : inner_(inner),
      members_(std::move(members)),
      max_block_(std::max(64, max_block_frames)),
      delay_(std::max(0, master_delay_frames)) {
    for (const auto& m : members_)
        total_slots_ += static_cast<int>(m.virtual_channels.size());
    scratch_.assign(static_cast<std::size_t>(std::max(1, total_slots_)),
                    std::vector<float>(static_cast<std::size_t>(max_block_), 0.f));
    slot_ptrs_.resize(scratch_.size());
    for (std::size_t i = 0; i < scratch_.size(); ++i)
        slot_ptrs_[i] = scratch_[i].data();
    out_slice_.resize(static_cast<std::size_t>(kMaxVirtualChannels), nullptr);
    const std::size_t master_slots =
        members_.empty() ? 0 : members_.front().virtual_channels.size();
    if (delay_ > 0) {
        delay_len_ = delay_;
        delay_lines_.assign(master_slots,
                            std::vector<float>(static_cast<std::size_t>(delay_len_), 0.f));
    }
}

void Renderer::set_active_output_channels(const std::vector<int>& /*master_physical*/) noexcept {
    if (inner_ == nullptr)
        return;
    try {
        std::vector<int> all;
        all.reserve(static_cast<std::size_t>(total_slots_));
        for (const auto& m : members_)
            all.insert(all.end(), m.virtual_channels.begin(), m.virtual_channels.end());
        inner_->set_active_output_channels(all);
    } catch (...) {
    }
}

void Renderer::set_block_host_time_ns(std::uint64_t host_time_ns) noexcept {
    if (inner_ != nullptr)
        inner_->set_block_host_time_ns(host_time_ns);
}

void Renderer::render(float** output_channels, int num_channels, int num_frames,
                      double sample_rate) noexcept {
    int done = 0;
    const int n = std::min(num_channels, kMaxVirtualChannels);
    while (done < num_frames) {
        const int frames = std::min(max_block_, num_frames - done);
        for (int c = 0; c < n; ++c)
            out_slice_[static_cast<std::size_t>(c)] = output_channels[c] + done;
        render_slice(out_slice_.data(), n, frames, sample_rate);
        done += frames;
    }
}

void Renderer::render_slice(float** out, int master_slots, int frames, double sample_rate) noexcept {
    if (inner_ == nullptr || total_slots_ <= 0)
        return;
    for (int s = 0; s < total_slots_; ++s)
        std::fill(slot_ptrs_[static_cast<std::size_t>(s)],
                  slot_ptrs_[static_cast<std::size_t>(s)] + frames, 0.f);
    inner_->render(slot_ptrs_.data(), total_slots_, frames, sample_rate);

    int slot = 0;
    for (std::size_t k = 0; k < members_.size(); ++k) {
        const auto& m = members_[k];
        const int count = static_cast<int>(m.virtual_channels.size());
        if (k == 0) {
            const int copy = std::min(count, master_slots);
            if (delay_len_ > 0) {
                int pos = delay_pos_;
                for (int c = 0; c < count; ++c) {
                    auto& line = delay_lines_[static_cast<std::size_t>(c)];
                    const float* src = slot_ptrs_[static_cast<std::size_t>(slot + c)];
                    pos = delay_pos_;
                    for (int i = 0; i < frames; ++i) {
                        const float delayed = line[static_cast<std::size_t>(pos)];
                        line[static_cast<std::size_t>(pos)] = src[i];
                        if (c < copy)
                            out[c][i] = delayed;
                        if (++pos == delay_len_)
                            pos = 0;
                    }
                }
                delay_pos_ = count > 0 ? pos : (delay_pos_ + frames) % delay_len_;
            } else {
                for (int c = 0; c < copy; ++c)
                    std::memcpy(out[c], slot_ptrs_[static_cast<std::size_t>(slot + c)],
                                sizeof(float) * static_cast<std::size_t>(frames));
            }
        } else if (m.ring != nullptr && count > 0) {
            m.ring->write(slot_ptrs_.data() + slot, frames);
        }
        slot += count;
    }
}

} // namespace lt::aggregate
