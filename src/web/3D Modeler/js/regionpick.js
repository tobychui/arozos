/*
    3D Modeler - which sketch region a click means

    While Extrude, Revolve, Sweep or Loft is open, the closed areas of every
    sketch they may use are shaded in the model and drawn through it. Areas
    of two sketches can lie over each other: the outline of a plate and a
    sketch drawn on the plate's face, often on the very same plane. Taking the
    nearest hit gave the big outline wherever it was in front (and, on one
    plane, whichever rounding put first), so the area inside it could not be
    picked. The smallest area under the pointer wins instead; a big area is
    still had wherever nothing smaller covers it. Of areas the same size the
    nearest wins.

        trianglesArea(positions)   area of a triangle list (x, y, z each)
        pickRegion(hits, areas)    hits: region indices nearest first (an
                                   index may repeat); areas: per region.
                                   Returns the index to use, or -1
*/

export function trianglesArea(positions) {
    let area = 0;
    for (let i = 0; i + 8 < positions.length; i += 9) {
        const ux = positions[i + 3] - positions[i];
        const uy = positions[i + 4] - positions[i + 1];
        const uz = positions[i + 5] - positions[i + 2];
        const vx = positions[i + 6] - positions[i];
        const vy = positions[i + 7] - positions[i + 1];
        const vz = positions[i + 8] - positions[i + 2];
        area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    }
    return area;
}

// Areas within this fraction of each other count as the same size
const SAME_SIZE = 1e-6;

export function pickRegion(hits, areas) {
    let best = -1;
    let bestArea = Infinity;
    hits.forEach(function (index) {
        if (index < 0) {
            return;
        }
        const area = areas[index];
        const size = typeof area === 'number' && isFinite(area) ? area : Infinity;
        if (best < 0 || size < bestArea * (1 - SAME_SIZE)) {
            best = index;
            bestArea = size;
        }
    });
    return best;
}
