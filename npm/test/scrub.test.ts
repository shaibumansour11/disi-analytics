import assert from 'node:assert/strict'
import { test } from 'node:test'

import { bareUrl, createScrubber, isExcluded, SHOWN } from '../src/scrub.js'

const el = (id: number, tagName: string, attributes: object, childNodes: object[] = []) => ({
  type: 2, id, tagName, attributes, childNodes,
})
const text = (id: number, textContent: string) => ({ type: 3, id, textContent })

const snapshot = (node: object) => ({ type: 2, timestamp: 1, data: { node } })
const change = (data: object) => ({ type: 3, timestamp: 1, data: { source: 0, ...data } })

const SECRETS = /Jane|jane|0700|token|secret/

// The failure this guards against is a customer's name in an attribute rrweb
// does not mask, so every place one could sit is filled with one.
test('no private value survives a snapshot', () => {
  const out = createScrubber()(
    snapshot(
      el(1, 'div', { class: 'row u-0700123456', id: 'jane@x.com', 'data-name': 'Jane', 'data-state': 'open' }, [
        text(2, 'Jane Doe'),
        el(3, 'a', { href: '/c/1?token=secret', title: 'Jane', 'aria-label': 'Call Jane' }, [text(4, '0700')]),
        el(5, 'input', { type: 'text', value: 'Jane', placeholder: 'Jane', name: 'jane' }),
        el(6, 'div', { style: 'width: 10px; background: url("https://x/jane.png?token=1")' }),
        el(7, 'link', { rel: 'canonical', href: 'https://x/jane' }),
        el(8, 'meta', { name: 'author', content: 'Jane' }),
        { type: 5, id: 9, textContent: 'Jane' },
      ]),
    ),
  )
  const json = JSON.stringify(out)

  assert.doesNotMatch(json, SECRETS)
  assert.match(json, /"data-state":"open"/)
  assert.match(json, /width: 10px/)
  assert.match(json, /"textContent":"\*{4} \*{3}"/)
})

test('no private value survives a change to the page', () => {
  const out = createScrubber()(
    change({
      adds: [{ parentId: 1, node: el(2, 'p', { title: 'Jane' }, [text(3, 'Jane')]) }],
      texts: [{ id: 4, value: 'Jane' }],
      attributes: [{ id: 5, attributes: { alt: 'Jane', src: '/jane.png', style: { background: 'url(/jane)' }, class: 'a' } }],
      removes: [],
    }),
  )
  const json = JSON.stringify(out)

  assert.doesNotMatch(json, SECRETS)
  assert.match(json, /"class":"a"/)
})

test('text the site marked as shown is kept, without its marker', () => {
  const json = JSON.stringify(createScrubber()(snapshot(el(1, 'p', {}, [text(2, SHOWN + 'Pricing')]))))
  assert.match(json, /"textContent":"Pricing"/)
})

test('stylesheets are left intact', () => {
  const scrub = createScrubber()
  const json = JSON.stringify(scrub(snapshot(el(1, 'style', {}, [text(2, '.a{color:red}')]))))
  assert.match(json, /\.a\{color:red\}/)

  const added = JSON.stringify(scrub(change({ adds: [{ parentId: 1, node: text(3, '.b{top:0}') }] })))
  assert.match(added, /\.b\{top:0\}/)
})

test('typing is reduced to whether there was any', () => {
  const scrub = createScrubber()
  const typed = scrub({ type: 3, timestamp: 1, data: { source: 5, id: 1, text: 'hunter2' } })
  // A fixed length: the length of a password is a hint too.
  assert.equal(typed?.data?.text, '****')
})

test('unknown event kinds are dropped rather than passed through', () => {
  const scrub = createScrubber()
  assert.equal(scrub({ type: 5, timestamp: 1, data: { payload: 'Jane' } }), undefined)
  assert.equal(scrub({ type: 3, timestamp: 1, data: { source: 11, payload: 'Jane' } }), undefined)
  assert.equal(scrub({ type: 3, timestamp: 1, data: { source: 99 } }), undefined)
})

test('query strings and fragments are removed from the page address', () => {
  assert.equal(bareUrl('https://a.com/x?token=1#y'), 'https://a.com/x')
  const meta = createScrubber()({ type: 4, timestamp: 1, data: { href: 'https://a.com/r?token=1', width: 1, height: 1 } })
  assert.equal(meta?.data?.href, 'https://a.com/r')
})

test('private pages are excluded, public ones are not', () => {
  for (const path of ['/login', '/en/sign-in', '/dashboard/contacts/42', '/inbox', '/checkout/', '/Reset-Password', '/billing/cards']) {
    assert.equal(isExcluded(path), true, path)
  }
  for (const path of ['/', '/pricing', '/blog/how-to-log-in-faster', '/contact']) {
    assert.equal(isExcluded(path), false, path)
  }
  assert.equal(isExcluded('/admin/users', ['/admin']), true)
  assert.equal(isExcluded('/administrators', ['/admin/']), false)
})
