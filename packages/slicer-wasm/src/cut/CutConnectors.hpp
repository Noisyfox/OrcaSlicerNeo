#pragma once
#include <functional>
#include "libslic3r/Model.hpp"

namespace Slic3r::Neo::Cutting {
struct SnapProfile {
    float space = 0.3f;
    float bulge = 0.15f;
};
indexed_triangle_set connector_mesh(const CutConnectorAttributes& attr, const SnapProfile& snap);
using ConnectorFootprint = std::function<bool(const Vec3d& world)>;
// Draft positions are in world coordinates. Radius and height are millimeters.
std::vector<size_t> invalid_cut_connectors(const ModelObject& source, int instance, const Transform3d& world_plane,
                                           const CutConnectors& connectors, const SnapProfile& snap, const ConnectorFootprint& fits);
void add_cut_connectors(ModelObject& staged, const Vec3d& instance_offset, const Transform3d& world_plane,
                        const CutConnectors& connectors, const SnapProfile& snap);
}
