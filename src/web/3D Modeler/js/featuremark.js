/*
    3D Modeler - where a feature changed the model

    Hovering a feature in the model browser outlines, in the model, what that
    feature made (viewport.js setFeatureMark draws it dotted light green), so
    the feature to edit is easy to find. Every face carries a name built from
    the feature that made it (kernel/naming.js): "<id>/start", "<id>/end+",
    "<id>/side:<curve>", "<id>/new", ... A face a later feature only trims or
    splits keeps its name, so the outline follows it.

        featureFaces(body, id)       indices of the faces of `body` (a
                                     described body: faces with name and
                                     edges) feature `id` made
        featureEdgePoints(body, id)  the edges of those faces as line
                                     segments: [x, y, z, x, y, z, ...], two
                                     points per segment, each edge once
*/

export function featureFaces(body, id) {
    const out = [];
    if (!body || !id || !Array.isArray(body.faces)) {
        return out;
    }
    const prefix = id + '/';
    body.faces.forEach(function (face, i) {
        if (face && typeof face.name === 'string' && face.name.indexOf(prefix) === 0) {
            out.push(i);
        }
    });
    return out;
}

export function featureEdgePoints(body, id) {
    const points = [];
    const edges = body && Array.isArray(body.edges) ? body.edges : [];
    const positions = body ? body.edgePositions : null;
    if (!positions) {
        return points;
    }
    const seen = new Set();
    featureFaces(body, id).forEach(function (f) {
        (body.faces[f].edges || []).forEach(function (e) {
            const edge = edges[e];
            if (seen.has(e) || !edge) {
                return;
            }
            seen.add(e);
            // edgePositions holds point pairs; an edge is `count` points from `start`
            const end = Math.min((edge.start + edge.count) * 3, positions.length);
            for (let k = edge.start * 3; k < end; k++) {
                points.push(positions[k]);
            }
        });
    });
    return points;
}
