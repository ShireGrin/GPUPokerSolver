#pragma once

enum class GpuLaunchMode {
    Environment = 0, // defer to GPUPOKER_MULTI_GPU (current behavior)
    Single = 1,      // force exactly 1 device, ignore env
    MultiAll = 2,    // request all compatible same-arch devices
    MultiCount = 3   // request exactly device_count devices
};

struct GpuLaunchOptions {
    GpuLaunchMode mode = GpuLaunchMode::Environment;
    int device_count = 0; // meaningful when mode == MultiCount
};
