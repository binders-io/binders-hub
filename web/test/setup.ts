import { configure } from '@testing-library/react'

// Run before every test file: what a test waits to find is given ten seconds, not one. A screen is fetched when it's
// first shown, and on a busy machine that alone can take several.
configure({ asyncUtilTimeout: 10_000 })

// Every browser can scroll an element to a place; jsdom only has the window's. A chat that scrolls to its last message
// as it opens would otherwise fail its screen here, and only when it opened fast enough to try.
if (typeof Element.prototype.scrollTo !== 'function') Element.prototype.scrollTo = () => {}
