import DOMPurify from 'dompurify'

// A diagram as nodes to put in the page, with anything that could run taken out. A diagram's source is in a note, which
// anyone in the Binder or any of its agents can write, and what Mermaid makes of it goes straight into the page. Mermaid
// sanitizes it too, with securityLevel strict (blocks.ts); this holds if that's ever changed or got past.
//
// Loaded with Mermaid, which brings DOMPurify anyway. The settings are Mermaid's own: without them DOMPurify takes out
// foreignObject, which is where a flowchart's labels are, so diagrams would draw with no words in them.

// DOMPurify gives nothing when it can't read what it's given: that's a drawing that failed, which the note says, rather
// than one drawn empty.
export const safeSvg = (svg: string): DocumentFragment => {
  const drawing = DOMPurify.sanitize(svg, {
    ADD_TAGS: ['foreignobject'],
    ADD_ATTR: ['dominant-baseline'],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    RETURN_DOM_FRAGMENT: true,
  })
  if (!drawing) throw new Error('The drawing couldn’t be made safe to show.')
  return drawing
}
