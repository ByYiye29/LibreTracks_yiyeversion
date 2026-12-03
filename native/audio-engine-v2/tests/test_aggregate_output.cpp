#include <doctest/doctest.h>

#include <lt_engine/devices/aggregate_output.h>

#include <cmath>
#include <vector>

using namespace lt;
using namespace lt::aggregate;

TEST_CASE("aggregate id round-trips, master first, max four, no duplicates") {
    const std::vector<std::string> ids = {
        "Windows Audio::Focusrite USB", "Windows Audio::X32", "Windows Audio::Realtek"};
    const auto id = make_id(ids);
    CHECK(is_aggregate_id(id));
    CHECK(parse_id(id) == ids);
    CHECK_FALSE(is_aggregate_id("Windows Audio::Focusrite USB"));
    CHECK(parse_id("Windows Audio::Focusrite USB").empty());

    const auto messy = make_id({"A::1", "A::1", " ", "A::2", "A::3", "A::4", "A::5"});
    CHECK(parse_id(messy) == std::vector<std::string>{"A::1", "A::2", "A::3", "A::4"});
}

TEST_CASE("virtual channels are split over the devices in order") {
    // 8 + 8 + 2 outputs: virtual 0-7, 8-15, 16-17.
    const std::vector<int> counts = {8, 8, 2};
    CHECK(channel_offsets(counts) == std::vector<int>{0, 8, 16});
    const auto parts = partition_channels(counts, {0, 1, 9, 8, 16, 17, 30, -1});
    REQUIRE(parts.size() == 3);
    CHECK(parts[0] == std::vector<int>{0, 1});
    CHECK(parts[1] == std::vector<int>{0, 1});
    CHECK(parts[2] == std::vector<int>{0, 1});

    const auto stereo = partition_channels(counts, {});
    CHECK(stereo[0] == std::vector<int>{0, 1});
    CHECK(stereo[1].empty());
}

TEST_CASE("latency alignment delays every path to the slowest") {
    CHECK(alignment_delays({300, 1200, 800}) == std::vector<int>{900, 0, 400});
    CHECK(ring_target_frames(256, 256, 1.0) > 512);
}

TEST_CASE("ring keeps order across the wrap") {
    FrameRing ring(2, 64);
    std::vector<float> l(50), r(50);
    for (int i = 0; i < 50; ++i) { l[i] = static_cast<float>(i); r[i] = -static_cast<float>(i); }
    const float* src[2] = {l.data(), r.data()};
    float frame[2];
    for (int round = 0; round < 5; ++round) {
        CHECK(ring.write(src, 50) == 50);
        for (int i = 0; i < 50; ++i) {
            REQUIRE(ring.read_frame(frame));
            CHECK(frame[0] == doctest::Approx(i));
            CHECK(frame[1] == doctest::Approx(-i));
        }
    }
    CHECK_FALSE(ring.read_frame(frame));
    // Full ring refuses the excess instead of overwriting unread frames.
    CHECK(ring.write(src, 50) == 50);
    CHECK(ring.write(src, 50) == 14);
}

namespace {

// Simulates two clocks: the master pushes blocks at `master_rate`, the
// secondary pulls blocks at `device_rate` (which drifts from it).
struct DriftSim {
    double master_rate;
    double device_rate;
    int master_block;
    int device_block;
};

struct DriftResult {
    int underruns = 0;
    int min_fill = 1 << 30;
    int max_fill = 0;
    double max_error = 0.0;  // sine reconstruction error once settled
};

DriftResult run_drift(const DriftSim& sim, double seconds) {
    const int target = ring_target_frames(sim.master_block, sim.device_block,
                                          sim.master_rate / sim.device_rate);
    FrameRing ring(1, target * 4);
    DriftReader reader(&ring, sim.master_rate, sim.device_rate, target);
    std::vector<float> in(static_cast<std::size_t>(sim.master_block));
    std::vector<float> out(static_cast<std::size_t>(sim.device_block));
    const double freq = 220.0;
    long long produced = 0;
    long long consumed = 0;
    double t_master = 0.0, t_device = 0.0;
    DriftResult result;
    const double end = seconds;
    std::vector<float> history;
    while (t_master < end || t_device < end) {
        if (t_master <= t_device) {
            for (int i = 0; i < sim.master_block; ++i)
                in[static_cast<std::size_t>(i)] = static_cast<float>(
                    std::sin(2.0 * 3.14159265358979323846 * freq * static_cast<double>(produced + i) / sim.master_rate));
            const float* src[1] = {in.data()};
            ring.write(src, sim.master_block);
            produced += sim.master_block;
            t_master += sim.master_block / sim.master_rate;
        } else {
            float* dst[1] = {out.data()};
            reader.render(dst, 1, sim.device_block);
            consumed += sim.device_block;
            t_device += sim.device_block / sim.device_rate;
            const int fill = ring.available();
            if (t_device > 5.0) {
                result.min_fill = std::min(result.min_fill, fill);
                result.max_fill = std::max(result.max_fill, fill);
                // A sine stays a sine: its amplitude never exceeds 1 and the
                // block is not silent.
                float peak = 0.f;
                for (float v : out) peak = std::max(peak, std::abs(v));
                result.max_error = std::max(result.max_error, std::abs(1.0 - peak));
            }
        }
    }
    result.underruns = reader.underruns();
    return result;
}

} // namespace

TEST_CASE("drift correction keeps a secondary device fed for minutes") {
    // 120 ppm fast secondary — a realistic crystal mismatch.
    const auto fast = run_drift({48000.0, 48000.0 * 1.00012, 256, 256}, 300.0);
    CHECK(fast.underruns == 0);
    CHECK(fast.min_fill > 0);
    CHECK(fast.max_error < 0.05);

    // 120 ppm slow secondary: without correction the ring would overflow.
    const auto slow = run_drift({48000.0, 48000.0 * 0.99988, 256, 480}, 300.0);
    CHECK(slow.underruns == 0);
    CHECK(slow.max_fill < 4 * ring_target_frames(256, 480, 1.0));
    CHECK(slow.max_error < 0.05);

    // Different nominal rates (44.1 kHz headphones next to a 48 kHz interface).
    const auto mixed = run_drift({48000.0, 44100.0, 512, 441}, 120.0);
    CHECK(mixed.underruns == 0);
    CHECK(mixed.max_error < 0.05);
}

namespace {

// Writes channel index + 1 into every frame, and remembers the layout.
struct FakeEngine final : AudioRenderCallback {
    std::vector<int> active;
    int last_channels = 0;
    void set_active_output_channels(const std::vector<int>& channels) noexcept override {
        active = channels;
    }
    void render(float** out, int channels, int frames, double) noexcept override {
        last_channels = channels;
        for (int c = 0; c < channels; ++c)
            for (int i = 0; i < frames; ++i)
                out[c][i] = static_cast<float>(c + 1);
    }
};

} // namespace

TEST_CASE("renderer gives the master its share and feeds the other devices") {
    FakeEngine engine;
    FrameRing ring_b(2, 1024);
    FrameRing ring_c(1, 1024);
    std::vector<Renderer::Member> members(3);
    members[0].virtual_channels = {0, 1};
    members[1].virtual_channels = {8, 9};
    members[1].ring = &ring_b;
    members[2].virtual_channels = {17};
    members[2].ring = &ring_c;
    Renderer renderer(&engine, members, 0, 128);
    renderer.set_active_output_channels({0, 1});
    CHECK(engine.active == std::vector<int>{0, 1, 8, 9, 17});

    std::vector<float> a(300), b(300);
    float* out[2] = {a.data(), b.data()};
    renderer.render(out, 2, 300, 48000.0);  // bigger than the scratch: sliced
    CHECK(engine.last_channels == 5);
    CHECK(a[299] == doctest::Approx(1.f));
    CHECK(b[0] == doctest::Approx(2.f));
    CHECK(ring_b.available() == 300);
    CHECK(ring_c.available() == 300);
    float frame[2];
    REQUIRE(ring_b.read_frame(frame));
    CHECK(frame[0] == doctest::Approx(3.f));
    CHECK(frame[1] == doctest::Approx(4.f));
    REQUIRE(ring_c.read_frame(frame));
    CHECK(frame[0] == doctest::Approx(5.f));
}

TEST_CASE("renderer delays the master to line up with slower devices") {
    FakeEngine engine;
    std::vector<Renderer::Member> members(1);
    members[0].virtual_channels = {0};
    Renderer renderer(&engine, members, 100, 64);
    std::vector<float> a(160, -1.f);
    float* out[1] = {a.data()};
    renderer.render(out, 1, 160, 48000.0);
    CHECK(a[99] == doctest::Approx(0.f));
    CHECK(a[100] == doctest::Approx(1.f));
}
