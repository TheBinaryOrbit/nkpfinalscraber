const MAX_TAG_LENGTH = 30;
const MAX_TAGS = 15;

// Labels whose values are never useful as tags (long free text, not categorical)
export const EXCLUDED_LABELS = new Set([
    'registered address',
    'care instructions',
    'sales package',
    'net quantity'
]);

/**
 * Pulls short, tag-worthy values out of an array of {label, value} entries
 */
export function collectValuesFrom(entries = []) {
    const values = [];

    entries.forEach(entry => {
        if (!entry || !entry.value) return;

        const label = (entry.label || '').trim().toLowerCase();
        if (EXCLUDED_LABELS.has(label)) return;

        const value = String(entry.value).trim();
        if (!value) return;
        if (value.length > MAX_TAG_LENGTH) return; // too long to be a tag
        if (/^(yes|no)$/i.test(value)) return; // booleans aren't useful tags

        // A value like "1 Drawer" or "Hinged" or "Brown" is exactly what we want.
        // Split on commas in case a field packs multiple values together.
        value.split(',').forEach(part => {
            const cleaned = part.trim();
            if (cleaned && cleaned.length <= MAX_TAG_LENGTH) {
                values.push(cleaned);
            }
        });
    });

    return values;
}

/**
 * @param {Object} details - { specifications, additionalInformation, materials }
 * @returns {{ tagsJson: string, convertTags: Array, tagTexts: string[] }}
 */
export function buildTags(details = {}) {
    const { specifications = [], additionalInformation = [], materials = [] } = details;

    const raw = [
        ...collectValuesFrom(specifications),
        ...collectValuesFrom(additionalInformation),
        ...collectValuesFrom(materials)
    ];

    // De-duplicate case-insensitively while preserving original casing/order
    const seen = new Set();
    const tagTexts = [];
    for (const text of raw) {
        const key = text.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            tagTexts.push(text);
        }
        if (tagTexts.length >= MAX_TAGS) break;
    }

    const convertTags = tagTexts.map(text => ({
        text,
        tiClasses: ['ti-valid']
    }));

    return {
        tagsJson: JSON.stringify(convertTags),
        convertTags,
        tagTexts
    };
}
