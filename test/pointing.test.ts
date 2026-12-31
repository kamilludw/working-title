import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { jsxDEV } from '../src/renderer/jsx-dev-runtime.ts'

it('writes the line of the source on every tag, but not on what is drawn or on a component', () => {
  const at = (lineNumber: number) => ({ fileName: '/Users/kim/src/app/src/renderer/Icon.tsx', lineNumber })
  const Label = (props: object) => createElement('i', props)
  const path = jsxDEV('path', { d: 'M0 0' }, undefined, false, at(4))
  const icon = jsxDEV('svg', { children: path }, undefined, false, at(3))
  const label = jsxDEV(Label, {}, 'label', false, at(2))
  const button = jsxDEV('button', { type: 'button', children: [icon, label] }, undefined, true, at(1))
  expect(renderToStaticMarkup(button)).toBe(
    '<button data-from="src/renderer/Icon.tsx:1" type="button"><svg><path d="M0 0"></path></svg><i></i></button>',
  )
})
