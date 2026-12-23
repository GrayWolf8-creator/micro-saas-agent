// P10 v4 Bazaar schema trim (OFFLINE RESEARCH COPY ONLY). Not deployed.
//
// Purpose: keep every paid route's PAYMENT-REQUIRED line ("PAYMENT-REQUIRED: " + base64 value + CRLF)
// under 8,000 bytes so default Python aiohttp (8,190-byte limit) can read the 402.
//
// Current trim (v4), applied to a deep copy of the challenge so module constants and free
// endpoints (GET /api/verdict/example, 402 body freeExample) are never changed:
// 1. Clone the whole challenge (structuredClone) before any change.
// 2. Drop schema.properties.output.description when it repeats resource.description.
// 3. Collapse nested schema. Payload roots are schema input body / queryParams / pathParams and
//    schema output example. A direct property of a payload root is level 1. Level-1 fields keep
//    their own shape. A deeper node (level >= 2, counting "properties" and array "items" hops)
//    that has "properties" or "items" becomes a described stub { type, description, required? }.
//    The stub keeps the node's own "required" list when it has one (v4, audit defect C).
// 4. Drop the "example" / "examples" JSON Schema keywords on schema nodes under schema input.
//    Keys inside "properties" (and similar name maps) are property names and are never deleted
//    (v4, audit defect B).
// 5. Cap every description inside the schema at 66 characters, cutting at a word boundary
//    (v4, audit defect D). If the text has no space in range, fall back to a hard 66 slice.
// 6. Keep one item in arrays inside extensions.bazaar.info.
// resource.description is never touched. openapi.json is built separately and is not trimmed.

export const P10_DESC_CAP = 66;

function stub(node) {
    const out = {};
    if (node.type !== undefined) out.type = node.type;
    if (typeof node.description === 'string') out.description = node.description;
    if (Array.isArray(node.required)) out.required = node.required.slice();
    return out;
}

// Keep level-1 payload fields; collapse deeper nodes that have properties/items into stubs.
function collapseNested(node, depth) {
    if (!node || typeof node !== 'object') return node;
    if (depth > 1 && (node.properties || node.items)) return stub(node);
    if (node.properties && typeof node.properties === 'object') {
        for (const [k, v] of Object.entries(node.properties)) node.properties[k] = collapseNested(v, depth + 1);
    }
    if (node.items && typeof node.items === 'object' && !Array.isArray(node.items)) {
        node.items = collapseNested(node.items, depth + 1);
    }
    return node;
}

function collapsePayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.properties && typeof payload.properties === 'object') {
        for (const [k, v] of Object.entries(payload.properties)) payload.properties[k] = collapseNested(v, 1);
    }
}

// Maps whose keys are names, not JSON Schema keywords.
const NAME_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);

function dropExampleKeywords(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(dropExampleKeywords); return; }
    delete node.example;
    delete node.examples;
    for (const [k, v] of Object.entries(node)) {
        if (NAME_MAPS.has(k)) {
            if (v && typeof v === 'object') for (const child of Object.values(v)) dropExampleKeywords(child);
        } else {
            dropExampleKeywords(v);
        }
    }
}

export function capAtWord(text, cap = P10_DESC_CAP) {
    if (typeof text !== 'string' || text.length <= cap) return text;
    const cut = text.slice(0, cap);
    // If the next character continues the same word, back up to the last space.
    // Back up only when the cut splits a word: the next character is a letter or digit.
    // A cut right before '-', '.', ',' etc. already ends a word (keeps "honeypot" in "honeypot-check").
    if (/[A-Za-z0-9]/.test(text.charAt(cap))) {
        const sp = cut.search(/\s\S*$/);
        if (sp > 0) return cut.slice(0, sp).replace(/[\s,;:]+$/, '');
    }
    return cut.replace(/\s+$/, '');
}

function capDescriptions(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(capDescriptions); return; }
    if (typeof node.description === 'string') node.description = capAtWord(node.description);
    for (const v of Object.values(node)) capDescriptions(v);
}

function keepOneItem(v, pick) {
    if (Array.isArray(v)) {
        if (pick && v === pick.array) {
            // GET /api/rails only: keep the recommended rail instead of the first one.
            const i = v.findIndex(r => r && typeof r === 'object' && r.rail === pick.rail);
            if (i > 0) v.splice(0, v.length, v[i]);
            else if (v.length > 1) v.length = 1;
        } else if (v.length > 1) v.length = 1;
        v.forEach(x => keepOneItem(x, pick)); return;
    }
    if (v && typeof v === 'object') for (const x of Object.values(v)) keepOneItem(x, pick);
}

// v3: only for GET /api/rails, identified by resource.url path exactly "/api/rails".
// Returns the example's rails array and recommended.rail, or null (then the trim is unchanged).
function railsPick(copy, bz) {
    const url = copy.resource && copy.resource.url;
    if (typeof url !== 'string') return null;
    let path;
    try { path = new URL(url).pathname; } catch { return null; }
    if (path !== '/api/rails') return null;
    const ex = bz.info && bz.info.output && bz.info.output.example;
    if (!ex || typeof ex !== 'object' || !Array.isArray(ex.rails) || !ex.recommended || typeof ex.recommended.rail !== 'string') return null;
    return { array: ex.rails, rail: ex.recommended.rail };
}

export function trimBazaarP10(challenge) {
    const bz0 = challenge && challenge.extensions && challenge.extensions.bazaar;
    if (!bz0 || !bz0.schema || !bz0.schema.properties) return challenge;
    const copy = structuredClone(challenge); // v4, audit defect A: never mutate shared objects
    const bz = copy.extensions.bazaar;
    const sch = bz.schema;
    const out = sch.properties.output;
    if (out && typeof out.description === 'string' && out.description === copy.resource.description) delete out.description;
    const inp = sch.properties.input && sch.properties.input.properties;
    if (inp) for (const h of ['body', 'queryParams', 'pathParams']) if (inp[h]) collapsePayload(inp[h]);
    if (out && out.properties && out.properties.example) collapsePayload(out.properties.example);
    if (sch.properties.input) dropExampleKeywords(sch.properties.input);
    capDescriptions(sch);
    if (bz.info) keepOneItem(bz.info, railsPick(copy, bz));
    return copy;
}
