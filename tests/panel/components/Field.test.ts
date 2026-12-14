// @vitest-environment happy-dom
import { flushPromises, shallowMount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import { ref } from 'vue'
import Field from '../../../src/panel/components/Field.vue'
import FieldBody from '../../../src/panel/components/Ui/FieldBody.vue'

const post = vi.fn(() => new Promise<{ data: string }>(() => {}))
const panelEvents: Record<string, () => void> = {}

vi.mock('kirbyuse', () => ({
  useContent: () => ({ contentChanges: ref({}) }),
  useHelpers: () => ({}),
  usePanel: () => ({
    api: { post },
    language: { code: null },
    languages: [],
    t: (key: string) => key,
  }),
  usePanelEvent: (event: string, handler: () => void) => {
    panelEvents[event] = handler
  },
}))

vi.mock('@kirby-tools/licensing/components', () => ({
  LicensingButtonGroup: {},
}))

const props = {
  name: 'preview',
  label: 'Live Preview',
  endpoints: { field: 'pages/about/fields/preview' },
  licenseStatus: 'active',
  licenseDialog: '',
} as const

it('keeps disabled off k-field', () => {
  const wrapper = shallowMount(Field, { props, attrs: { disabled: true } })

  expect(wrapper.findComponent(FieldBody).attributes('disabled')).toBeUndefined()
})

it('starts no render after the unmount for a model.update queued behind a running render', async () => {
  let finishRender!: (response: { data: string }) => void
  post.mockReset().mockReturnValueOnce(new Promise((resolve) => (finishRender = resolve)))

  const wrapper = shallowMount(Field, { props })
  panelEvents['model.update']!()
  wrapper.unmount()
  finishRender({ data: '' })
  await flushPromises()

  expect(post).toHaveBeenCalledTimes(1)
})
