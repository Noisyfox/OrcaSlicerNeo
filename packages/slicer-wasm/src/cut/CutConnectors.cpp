#include "CutConnectors.hpp"
#include "CutSection.hpp"
#include "libslic3r/ClipperUtils.hpp"
#include "libslic3r/Geometry.hpp"
#include <map>
#include <set>

namespace Slic3r::Neo::Cutting {
indexed_triangle_set connector_mesh(const CutConnectorAttributes& attr, const SnapProfile& snap)
{
    if (attr.type == CutConnectorType::Snap) return its_make_snap(1., 1., snap.space, snap.bulge);
    const int sectors = attr.shape == CutConnectorShape::Circle ? 360 : attr.shape == CutConnectorShape::Square ? 4 :
                        attr.shape == CutConnectorShape::Hexagon ? 6 : 3;
    if (attr.style == CutConnectorStyle::Prism) return its_make_cylinder(1., 1., 2.*PI/sectors);
    if (attr.type == CutConnectorType::Dowel) return its_make_frustum_dowel(1., 1., sectors);
    return its_make_frustum(1., 1., 2.*PI/sectors);
}

std::vector<size_t> invalid_cut_connectors(const ModelObject& source, int instance, const Transform3d& plane,
                                           const CutConnectors& connectors, const SnapProfile& snap, const ConnectorFootprint& fits)
{
    if (connectors.empty()) return {};
    const auto bounds = source.instance_bounding_box(instance);
    std::map<CutConnectorAttributes, BoundingBoxf3> shape_bounds;
    std::set<size_t> invalid;
    for (size_t i = 0; i < connectors.size(); ++i) {
        const auto& c = connectors[i];
        if (!c.pos.allFinite() || !std::isfinite(c.radius) || !std::isfinite(c.height) ||
            !(c.radius > 0 && c.height > 0 && c.radius_tolerance >= 0 && c.height_tolerance >= 0) ||
            std::abs((plane.inverse()*c.pos).z()) > EPSILON) {
            invalid.insert(i); continue;
        }
        Transform3d frame = plane;
        frame.translation() = c.pos;
        auto [it, inserted] = shape_bounds.try_emplace(c.attribs);
        if (inserted) it->second = bounding_box(connector_mesh(c.attribs, snap));
        const auto extent = it->second.transformed(frame * Geometry::scale_transform(Vec3d(c.radius, c.radius, c.height)));
        if (!bounds.contains(extent) || !fits(c.pos)) invalid.insert(i);
        const auto shape = c.attribs.shape;
        const int samples = shape == CutConnectorShape::Circle ? 60 : shape == CutConnectorShape::Square ? 4 :
                            shape == CutConnectorShape::Hexagon ? 6 : 3;
        for (int j = 0; !invalid.count(i) && j < samples; ++j) {
            const double a = 2.*PI*j/samples;
            if (!fits(frame * Vec3d(-c.radius*std::sin(a), c.radius*std::cos(a), 0.))) invalid.insert(i);
        }
        for (size_t j = 0; j < i; ++j)
            if ((connectors[j].pos-c.pos).norm() < c.radius+connectors[j].radius) {
                invalid.insert(i); invalid.insert(j);
            }
    }
    return { invalid.begin(), invalid.end() };
}

void add_cut_connectors(ModelObject& staged, const Vec3d& instance_offset, const Transform3d& plane,
                        const CutConnectors& connectors, const SnapProfile& snap)
{
    size_t id = staged.cut_id.connectors_cnt();
    for (const auto& c : connectors) {
        const auto attr = c.attribs;
        const bool dowel = attr.type == CutConnectorType::Dowel;
        auto* volume = staged.add_volume(TriangleMesh(connector_mesh(attr, snap)), ModelVolumeType::NEGATIVE_VOLUME);
        Transform3d frame = plane;
        frame.translation() = c.pos-instance_offset;
        if (!dowel) frame.translation() += plane.linear().col(2) * (0.5*c.height);
        const double height = dowel && attr.style == CutConnectorStyle::Prism ? 2.*c.height : c.height;
        volume->set_transformation(frame * Geometry::rotation_transform(Vec3d(0.,0.,-c.z_angle)) *
            Geometry::scale_transform(Vec3d(c.radius,c.radius,height)));
        volume->cut_info = { attr.type, c.radius_tolerance, c.height_tolerance };
        volume->name = "Connector-" + std::to_string(++id);
    }
    staged.cut_id.increase_connectors_cnt(connectors.size());
}
}
