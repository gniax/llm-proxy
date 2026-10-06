'use strict';

function extractJson(text) {
  const raw = String(text || '').trim();
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const start = raw.indexOf(open);
    const end = raw.lastIndexOf(close);
    if (start !== -1 && end > start) candidates.push(raw.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object') return JSON.stringify(parsed);
    } catch {}
  }
  return null;
}

function jsonInstruction(responseFormat) {
  if (!responseFormat || responseFormat.type === 'text') return '';
  if (responseFormat.type === 'json_schema') {
    const schema = responseFormat.json_schema?.schema || responseFormat.json_schema || {};
    return `Réponds UNIQUEMENT avec un objet JSON valide conforme à ce JSON Schema, sans texte autour ni bloc markdown :\n${JSON.stringify(schema)}`;
  }
  return 'Réponds UNIQUEMENT avec un objet JSON valide, sans texte autour ni bloc markdown.';
}

function wantsJson(responseFormat) {
  return Boolean(responseFormat && ['json_object', 'json_schema'].includes(responseFormat.type));
}

module.exports = { extractJson, jsonInstruction, wantsJson };
