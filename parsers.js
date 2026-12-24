/**
 * parsers.js
 *
 * Pure parsers for the vMix TCP API text protocol. Kept side-effect free so they
 * can be unit-tested against real captured strings without opening a socket.
 */

'use strict';

/**
 * Parse a vMix "TALLY OK ..." line into per-input program/preview booleans.
 *
 * The tally string is one digit per input: 0 = off, 1 = program, 2 = preview.
 * Example: "TALLY OK 0121" -> inputs 1..4.
 *
 * @param {string} line - A full line, e.g. "TALLY OK 0121".
 * @param {number} [maxInputs=32] - Cap the number of inputs returned.
 * @returns {Array<{input:number, state:number, program:boolean, preview:boolean}>}
 *          One entry per input (1-based), or [] for a non-TALLY/invalid line.
 */
function parseTally(line, maxInputs = 32) {
  if (typeof line !== 'string') {
    return [];
  }
  const match = line.match(/^TALLY OK (\d*)/);
  if (!match) {
    return [];
  }
  const digits = match[1];
  const updates = [];
  for (let i = 0; i < digits.length && i < maxInputs; i++) {
    const state = Number(digits.charAt(i));
    updates.push({
      input: i + 1,
      state,
      program: state === 1,
      preview: state === 2
    });
  }
  return updates;
}

/**
 * Parse a vMix "ACTS OK <Category> <Value>" line.
 *
 * Example: "ACTS OK Recording 1" -> { category: 'Recording', active: true }.
 *
 * @param {string} line - A full line, e.g. "ACTS OK Streaming 0".
 * @returns {{category:string, active:boolean}|null} Parsed status, or null if
 *          the line is not a well-formed ACTS update.
 */
function parseActs(line) {
  if (typeof line !== 'string') {
    return null;
  }
  const match = line.match(/^ACTS OK (\S+) (\S+)/);
  if (!match) {
    return null;
  }
  return { category: match[1], active: match[2] === '1' };
}

/**
 * Build the vMix `FUNCTION SetOutputN ...` command for a matrix route, or null if
 * the route is not expressible (e.g. the target is not a routable output).
 *
 * Only vMix Outputs 2-8 are routable; Output 1 is Program-locked and Fullscreen
 * outputs cannot take an input, so those never reach here as `kind: 'output'`.
 *
 * @param {{kind:string, inputNumber?:number, value?:string}} sourceMeta
 * @param {{kind:string, number?:number}} targetMeta
 * @returns {string|null} e.g. "FUNCTION SetOutput2 Value=Input&Input=1"
 */
function buildRouteCommand(sourceMeta, targetMeta) {
  if (!sourceMeta || !targetMeta || targetMeta.kind !== 'output') {
    return null;
  }
  if (sourceMeta.kind === 'input') {
    return `FUNCTION SetOutput${targetMeta.number} Value=Input&Input=${sourceMeta.inputNumber}`;
  }
  if (sourceMeta.kind === 'value') {
    return `FUNCTION SetOutput${targetMeta.number} Value=${sourceMeta.value}`;
  }
  return null;
}

/**
 * Split buffered vMix TCP data into complete messages.
 *
 * Most replies are single CRLF-terminated lines. The XML reply is a "XML <n>"
 * header line followed by n bytes of document (including its trailing CRLF), so
 * it is read by length: the document itself may contain line breaks.
 *
 * @param {Buffer} buffer - Everything received and not yet consumed.
 * @returns {{messages:Array<{type:'line'|'xml', text:string}>, rest:Buffer}}
 */
function splitMessages(buffer) {
  const messages = [];
  let rest = buffer;
  for (;;) {
    const end = rest.indexOf('\r\n');
    if (end === -1) {
      break;
    }
    const line = rest.toString('utf8', 0, end).trim();
    const header = line.match(/^XML (\d+)$/);
    if (header) {
      const start = end + 2;
      const stop = start + Number(header[1]);
      if (rest.length < stop) {
        break; // wait for the rest of the document
      }
      messages.push({ type: 'xml', text: rest.toString('utf8', start, stop).trim() });
      rest = rest.subarray(stop);
    } else {
      messages.push({ type: 'line', text: line });
      rest = rest.subarray(end + 2);
    }
  }
  return { messages, rest };
}

/**
 * Parse the routable (type="output") outputs from a vMix XML state document.
 *
 * @param {string} xml
 * @returns {Array<{number:number, source:string, inputNumber:(number|null)}>}
 */
function parseOutputs(xml) {
  if (typeof xml !== 'string') {
    return [];
  }
  const outputs = [];
  for (const [element] of xml.matchAll(/<output [^>]*\/>/g)) {
    const attr = (name) => (element.match(new RegExp(` ${name}="([^"]*)"`)) || [])[1];
    if (attr('type') !== 'output') {
      continue;
    }
    const inputNumber = attr('inputNumber');
    outputs.push({
      number: Number(attr('number')),
      source: attr('source'),
      inputNumber: inputNumber === undefined ? null : Number(inputNumber)
    });
  }
  return outputs;
}

/**
 * Find the matrix source showing on an output, or null if the matrix does not
 * expose it (a Mix or Replay source, or an input beyond the listed ones).
 *
 * @param {{source:string, inputNumber:(number|null)}} output
 * @param {Map<number, {kind:string, inputNumber?:number, value?:string}>} sourceMetaById
 * @returns {number|null}
 */
function findSourceId(output, sourceMetaById) {
  for (const [id, meta] of sourceMetaById) {
    const matches = meta.kind === 'input'
      ? output.source === 'Input' && output.inputNumber === meta.inputNumber
      : output.source === meta.value;
    if (matches) {
      return id;
    }
  }
  return null;
}

/** Decode the character references that can appear in an XML attribute. */
function decodeXml(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ref) => {
    if (ref[0] !== '#') {
      return named[ref];
    }
    const hex = ref[1] === 'x';
    return String.fromCodePoint(parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10));
  });
}

/**
 * Parse the input names from a vMix XML state document.
 *
 * @param {string} xml
 * @returns {Map<number, string>} Input number to title; untitled inputs are omitted.
 */
function parseInputNames(xml) {
  const names = new Map();
  if (typeof xml !== 'string') {
    return names;
  }
  for (const [element] of xml.matchAll(/<input [^>]*>/g)) {
    const number = element.match(/ number="(\d+)"/);
    const title = element.match(/ title="([^"]*)"/);
    if (number && title && title[1]) {
      names.set(Number(number[1]), decodeXml(title[1]));
    }
  }
  return names;
}

module.exports = {
  parseInputNames,
  parseTally,
  parseActs,
  buildRouteCommand,
  splitMessages,
  parseOutputs,
  findSourceId
};
