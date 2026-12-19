<script setup lang="ts">
import type { PropType } from 'vue'
import type { PreviewFieldLabels } from '../types'
import { licenseProps } from '@kirby-tools/licensing'
import { LicensingButtonGroup } from '@kirby-tools/licensing/components'
import { debounce } from 'es-toolkit'
import { useContent, useHelpers, usePanel, usePanelEvent } from 'kirbyuse'
import {
  disabled as disabledProp,
  help as helpProp,
  id as idProp,
  name as nameProp,
} from 'kirbyuse/props'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import { coalesce } from '../utils/coalesce'
import { resolvePreviewLink } from '../utils/link'
import FieldBody from './Ui/FieldBody.vue'

interface RenderOptions {
  persistScrollPosition?: boolean
}

const props = defineProps({
  // Declared to keep `disabled` off `k-field`, so the field never looks disabled.
  ...disabledProp,
  ...helpProp,
  ...idProp,
  ...nameProp,
  label: {
    type: String,
    required: true,
  },
  endpoints: {
    type: Object as PropType<{ field: string }>,
    required: true,
  },
  updateInterval: {
    type: [Number, Boolean] as PropType<number | false>,
    default: 500,
  },
  aspectRatio: String,
  ...licenseProps,
})

const panel = usePanel()
const helpers = useHelpers()
const { contentChanges } = useContent()

const hasLicenseButtons = !__PLAYGROUND__
const labels: PreviewFieldLabels = {
  open: panel.t('open'),
  renderError: panel.t('johannschopplich.preview.error.render'),
  restart: panel.t('johannschopplich.preview.restart'),
}

const body = useTemplateRef<InstanceType<typeof FieldBody>>('body')
const isRendering = ref(false)
const hasError = ref(false)
// The visible frame stays until the hidden one has loaded the next render.
const frameUrls = ref<(string | undefined)[]>([undefined, undefined])
const activeFrameIndex = ref(0)

const isTopbarVisible = ref(true)
const topbarHeight = ref(32)
const headerHeight = ref(65)

const containerHeight = computed(
  () =>
    `calc(100dvh - ${
      isTopbarVisible.value
        ? // Subtract the topbar's bottom margin.
          `calc(${topbarHeight.value}px + 5.75rem)`
        : // Sticky columns have applied `top: calc(var(--header-sticky-offset) + 2vh)`.
          '2vh'
    } - ${headerHeight.value}px - 2.75rem`,
)

const renderPreviewSerially = coalesce(renderPreview)
const debouncedRenderPreview = debounce(renderPreviewSerially, props.updateInterval || 500)
let lastRenderedContent: string | undefined
let topbarObserver: IntersectionObserver | undefined
const unmountController = new AbortController()

watch(contentChanges, (newValue) => {
  if (props.updateInterval !== false && JSON.stringify(newValue) !== lastRenderedContent) {
    debouncedRenderPreview(newValue)
  }
})

watch(
  // Will be `null` in single-language setups.
  () => panel.language.code,
  () => {
    renderUnsavedContent()
  },
)

usePanelEvent('page.changeTitle', renderUnsavedContent)
usePanelEvent('site.changeTitle', renderUnsavedContent)
usePanelEvent('file.sort', renderUnsavedContent)
usePanelEvent('model.update', renderUnsavedContent)

onMounted(() => {
  renderUnsavedContent()

  const topbar = document.querySelector<HTMLElement>('.k-topbar')
  const header = document.querySelector<HTMLElement>('.k-header')

  if (!props.aspectRatio && topbar && header) {
    topbarHeight.value = topbar.offsetHeight
    headerHeight.value = header.offsetHeight

    topbarObserver = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return
        isTopbarVisible.value = entry.isIntersecting
        if (entry.isIntersecting) {
          topbarHeight.value = (entry.target as HTMLElement).offsetHeight
        }
      },
      {
        threshold: [0],
        rootMargin: '64px 0px 0px 0px',
      },
    )

    topbarObserver.observe(topbar)
  }

  window.addEventListener('message', handleMessage, {
    signal: unmountController.signal,
  })
})

onBeforeUnmount(() => {
  unmountController.abort()
  debouncedRenderPreview.cancel()
  topbarObserver?.disconnect()

  for (const url of frameUrls.value) {
    if (url) URL.revokeObjectURL(url)
  }
})

function renderUnsavedContent(options?: RenderOptions) {
  debouncedRenderPreview.cancel()
  renderPreviewSerially(contentChanges.value, options)
}

function openPreviewInTab() {
  const url = frameUrls.value[activeFrameIndex.value]
  if (!url) return
  window.open(new URL(url), '_blank')
}

async function renderPreview(
  content: Record<string, unknown>,
  { persistScrollPosition = true }: RenderOptions = {},
) {
  // A render that waited for the one before may start after the unmount.
  if (unmountController.signal.aborted) return

  isRendering.value = true

  try {
    const { data: html } = await panel.api.post<{ data: string }>(
      `${props.endpoints.field}/render`,
      { content },
    )

    if (unmountController.signal.aborted) return

    const currentIndex = activeFrameIndex.value
    const nextIndex = currentIndex === 0 ? 1 : 0
    const currentUrl = frameUrls.value[currentIndex]
    // Left behind by a render that failed before its frame was shown.
    const abandonedUrl = frameUrls.value[nextIndex]
    frameUrls.value[nextIndex] = URL.createObjectURL(new Blob([html], { type: 'text/html' }))

    if (abandonedUrl) {
      URL.revokeObjectURL(abandonedUrl)
    }

    await nextTick()
    const iframe = body.value?.iframes[nextIndex]
    if (!iframe) return
    await new Promise<void>((resolve) => {
      iframe.addEventListener('load', () => resolve(), { once: true })
    })

    const scrollPosition = persistScrollPosition
      ? readScrollPosition(body.value?.iframes[currentIndex])
      : undefined

    if (scrollPosition) {
      iframe.contentWindow?.scrollTo(0, scrollPosition)
    }

    activeFrameIndex.value = nextIndex
    hasError.value = false
    lastRenderedContent = JSON.stringify(content)

    // Without a source, the previous frame leaves the DOM along with its document.
    frameUrls.value[currentIndex] = undefined

    if (currentUrl) {
      URL.revokeObjectURL(currentUrl)
    }
  } catch (error) {
    console.error(error)
    hasError.value = true
  } finally {
    isRendering.value = false
  }
}

function readScrollPosition(iframe: HTMLIFrameElement | null | undefined) {
  try {
    return iframe?.contentWindow?.scrollY
  } catch {
    // The frame followed a link off the Panel's origin.
    return undefined
  }
}

async function handleMessage({ data, source }: MessageEvent) {
  // Only the preview frames may save or navigate the Panel.
  if (!source || !body.value?.iframes.some((iframe) => iframe?.contentWindow === source)) {
    return
  }

  if (data.type === 'save') {
    panel.events.emit(`${panel.context}.save`)
    return
  }

  if (data.type === 'link') {
    if (!URL.canParse(data.href) || helpers.url.hasDangerousScheme(data.href)) {
      return
    }

    const target = resolvePreviewLink(new URL(data.href), {
      origin: window.location.origin,
      siteUrl: panel.urls.site,
      locales: panel.languages.map((language) => language.code),
    })

    if (target.type === 'external') {
      window.open(data.href, '_blank', 'noopener')
      return
    }

    if (target.type === 'none') {
      return
    }

    if (target.type === 'preview') {
      ;(source as Window).location.href = data.href
      return
    }

    // Custom implementation of `panel.open` to avoid error notifications.
    try {
      panel.isLoading = true
      const state = await panel.get(target.path)
      panel.set(state)
    } catch (error) {
      console.error(error)
    } finally {
      panel.isLoading = false
    }
  }
}
</script>

<template>
  <FieldBody
    :id="id"
    ref="body"
    :help="help"
    :label="label"
    :name="name"
    :labels="labels"
    :aspect-ratio="aspectRatio"
    :container-height="containerHeight"
    :frame-urls="frameUrls"
    :active-frame-index="activeFrameIndex"
    :is-rendering="isRendering"
    :has-error="hasError"
    @open="openPreviewInTab()"
    @restart="renderUnsavedContent()"
    @retry="renderUnsavedContent({ persistScrollPosition: false })"
  >
    <template v-if="hasLicenseButtons" #options>
      <LicensingButtonGroup
        :dialog="licenseDialog"
        :license-status="licenseStatus"
        pricing-url="https://kirby.tools/live-preview/buy"
        variant="filled"
      />
    </template>
  </FieldBody>
</template>
