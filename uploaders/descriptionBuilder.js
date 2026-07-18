
export function escapeHtml(str = '') {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function buildListSection(title, entries = []) {
    if (!entries || entries.length === 0) return '';

    const items = entries
        .filter(e => e && e.label)
        .map(e => `<li><strong>${escapeHtml(e.label)}:</strong> ${escapeHtml(e.value || '')}</li>`)
        .join('');

    if (!items) return '';

    return `<h3>${escapeHtml(title)}</h3><ul>${items}</ul>`;
}

/**
 * @param {Object} details - { specifications, additionalInformation, materials, careInstructions, intro, sourceLink }
 * @param {string} [details.intro] - optional short paragraph to place at the top
 * @param {string} [details.sourceLink] - original product page URL (photo-href), linked at the bottom
 * @returns {string} HTML description
 */
export function buildDescription(details = {}) {
    const {
        intro = '',
        specifications = [],
        additionalInformation = [],
        materials = [],
        careInstructions = [],
        sourceLink = ''
    } = details;

    const parts = [];

    if (intro) {
        parts.push(`<p>${escapeHtml(intro)}</p>`);
    }

    parts.push(buildListSection('Specifications', specifications));
    parts.push(buildListSection('Additional Information', additionalInformation));
    parts.push(buildListSection('Materials', materials));
    parts.push(buildListSection('Care Instructions', careInstructions));

    if (sourceLink) {
        const safeLink = escapeHtml(sourceLink);
        parts.push(`<p><a href="${safeLink}" target="_blank" rel="noopener">View original product page</a></p>`);
    }

    const html = parts.filter(Boolean).join('');

    return html || '<p></p>';
}
