<script lang="ts">
import type { LicenseStatus } from "@kirby-tools/licensing";
import type { DevicePreset, SectionResponse } from "../types";
import { LicensingButtonGroup } from "@kirby-tools/licensing/components";
import {
  computed,
  isKirby5,
  nextTick,
  onBeforeUnmount,
  ref,
  useApi,
  useContent,
  useHelpers,
  useI18n,
  usePanel,
  useSection,
  watch,
} from "kirbyuse";
import { section } from "kirbyuse/props";
import throttle from "throttleit";
import { joinURL } from "ufo";
import { usePluginContext } from "../composables";
import { coalesce } from "../utils/coalesce";

const propsDefinition = {
  ...section,
};

export default {
  inheritAttrs: false,
};
</script>

<script setup lang="ts">
const props = defineProps(propsDefinition);

const _isKirby5 = isKirby5();
const panel = usePanel();
const api = useApi();
const helpers = useHelpers();
const { t } = useI18n();

interface RenderOptions {
  persistScrollPosition?: boolean;
}

const DEVICE_VIEWPORT_PRESETS: Record<DevicePreset, number> = {
  mobile: 390,
  tablet: 768,
  desktop: 1440,
};
const DEVICE_PRESETS = Object.keys(DEVICE_VIEWPORT_PRESETS) as DevicePreset[];

// #region Section props
const label = ref<string>();
const pageId = ref<string>();
const updateInterval = ref<SectionResponse["updateInterval"]>();
const interactable = ref<boolean>();
const aspectRatio = ref<string>();
const updateStrategy = ref<SectionResponse["updateStrategy"]>();

const help = ref<string | null>();
// #endregion

// #region Runtime state
const isRendering = ref(false);
const hasError = ref(false);
// The visible frame stays until the hidden one has loaded the next render.
const frameUrls = ref<(string | undefined)[]>([undefined, undefined]);
const activeFrameIndex = ref(0);
const devicePreview = ref<DevicePreset>();
const isInsetDevicePreview = ref(false);
const previewIframeStyles = ref<Record<string, string | number>>({});
const licenseStatus = ref<LicenseStatus>();

const container = ref<HTMLElement>();
const iframes: (HTMLIFrameElement | null)[] = [];

let throttledRenderPreview: typeof renderPreview | undefined;
let lastRenderedContent: string | undefined;
let topbarObserver: IntersectionObserver | undefined;
let resizeObserver: ResizeObserver | undefined;
const unmountController = new AbortController();
// #endregion

const { contentChanges } = useContent();

watch(contentChanges, (newValue) => {
  if (
    throttledRenderPreview &&
    updateInterval.value !== false &&
    updateStrategy.value === "interval" &&
    JSON.stringify(newValue) !== lastRenderedContent
  ) {
    throttledRenderPreview(newValue);
  }
});

watch(
  // Will be `null` in single-language setups.
  () => panel.language.code,
  () => {
    renderUnsavedContent();
  },
);

const activeFrameUrl = computed(() => frameUrls.value[activeFrameIndex.value]);

const isTopbarVisible = ref(true);
const topbarHeight = ref(32);
const headerHeight = ref(65);

const containerHeight = computed(
  () =>
    `calc(100dvh - ${
      isTopbarVisible.value
        ? // Subtract the topbar's bottom margin.
          `calc(${topbarHeight.value}px + 5.75rem)`
        : // Sticky columns have applied `top: calc(var(--header-sticky-offset) + 2vh)`.
          "2vh"
    } - ${headerHeight.value}px - 2.75rem`,
);

(async () => {
  const { load } = useSection();
  const [context, response] = await Promise.all([
    usePluginContext(),
    load({
      parent: props.parent,
      name: props.name,
    }) as Promise<SectionResponse>,
  ]);

  label.value = t(response.label) || panel.t("johannschopplich.preview.label");
  pageId.value = response.pageId;
  updateInterval.value = response.updateInterval;
  interactable.value = response.interactable;
  aspectRatio.value = response.aspectRatio || undefined;
  updateStrategy.value = response.updateStrategy;
  help.value = response.help;
  licenseStatus.value = __PLAYGROUND__ ? "active" : context.licenseStatus;

  // The update interval can be `false`, so fall back to the default of 500 ms.
  throttledRenderPreview = throttle(
    coalesce(renderPreview),
    updateInterval.value || 500,
  );

  renderUnsavedContent();

  // Equals the `mounted` lifecycle hook.
  await nextTick();

  // An unmount during the load has already run the cleanup.
  if (unmountController.signal.aborted) return;

  const topbar = document.querySelector<HTMLElement>(".k-topbar");
  const header = document.querySelector<HTMLElement>(".k-header");

  if (!aspectRatio.value && topbar && header) {
    topbarHeight.value = topbar.offsetHeight;
    headerHeight.value = header.offsetHeight;

    topbarObserver = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        isTopbarVisible.value = entry.isIntersecting;
        if (entry.isIntersecting) {
          topbarHeight.value = (entry.target as HTMLElement).offsetHeight;
        }
      },
      {
        threshold: [0],
        rootMargin: "64px 0px 0px 0px",
      },
    );

    topbarObserver.observe(topbar);
  }

  resizeObserver = new ResizeObserver(() => updatePreviewStyles());
  resizeObserver.observe(container.value!);

  window.addEventListener("message", handleMessage, {
    signal: unmountController.signal,
  });

  if (updateStrategy.value === "blur") {
    document.body.addEventListener(
      "blur",
      () => {
        if (JSON.stringify(contentChanges.value) !== lastRenderedContent) {
          throttledRenderPreview?.(contentChanges.value);
        }
      },
      { capture: true, signal: unmountController.signal },
    );
  }
})();

// Keep these synchronous – an unmount before the async setup resolves would
// run `off` first, which mitt silently ignores.
panel.events.on("page.changeTitle", renderUnsavedContent);
panel.events.on("site.changeTitle", renderUnsavedContent);
panel.events.on("file.sort", renderUnsavedContent);
panel.events.on("model.update", renderUnsavedContent);

onBeforeUnmount(() => {
  unmountController.abort();
  topbarObserver?.disconnect();
  resizeObserver?.disconnect();

  panel.events.off("page.changeTitle", renderUnsavedContent);
  panel.events.off("site.changeTitle", renderUnsavedContent);
  panel.events.off("file.sort", renderUnsavedContent);
  panel.events.off("model.update", renderUnsavedContent);

  for (const url of frameUrls.value) {
    if (url) URL.revokeObjectURL(url);
  }
});

function renderUnsavedContent(options?: RenderOptions) {
  throttledRenderPreview?.(contentChanges.value, options);
}

function openPreviewInTab() {
  if (!activeFrameUrl.value) return;
  window.open(new URL(activeFrameUrl.value), "_blank");
}

function setFrameUrl(index: number, url: string | undefined) {
  // Vue 2 doesn't track an assignment to an array index.
  frameUrls.value.splice(index, 1, url);
}

function setDevicePreview(device: DevicePreset) {
  devicePreview.value = device === devicePreview.value ? undefined : device;
  updatePreviewStyles();
}

async function updatePreviewStyles() {
  // Wait for the container to have the updated size.
  await nextTick();

  if (!container.value || !devicePreview.value) {
    isInsetDevicePreview.value = false;
    return;
  }

  const deviceWidth = DEVICE_VIEWPORT_PRESETS[devicePreview.value];
  const containerWidth = container.value.clientWidth;
  const containerHeight = container.value.clientHeight;
  const scale = containerWidth / deviceWidth;

  isInsetDevicePreview.value = deviceWidth < containerWidth;

  previewIframeStyles.value = {
    width: `${deviceWidth}px`,
    height: scale < 1 ? `${containerHeight / scale}px` : "100%",
    transform: scale < 1 ? `scale(${scale})` : "none",
    transformOrigin: "top center",
    position: "absolute",
    top: 0,
    left: "50%",
    // Offset by half the width to center the device viewport.
    marginLeft: `${-deviceWidth / 2}px`,
  };
}

async function renderPreview(
  content: Record<string, unknown>,
  { persistScrollPosition = true }: RenderOptions = {},
) {
  // A render that waited for the one before may start after the unmount.
  if (unmountController.signal.aborted) return;

  isRendering.value = true;

  try {
    const { data: html } = await api.post<{ data: string }>(
      "__live-preview__/render",
      {
        pageId: pageId.value,
        content,
        interactable: interactable.value,
        parent: props.parent,
      },
    );

    if (unmountController.signal.aborted) return;

    const current = activeFrameIndex.value;
    const next = current === 0 ? 1 : 0;
    const currentUrl = frameUrls.value[current];
    // Left behind by a render that failed before its frame was shown.
    const abandonedUrl = frameUrls.value[next];
    setFrameUrl(
      next,
      URL.createObjectURL(new Blob([html], { type: "text/html" })),
    );

    if (abandonedUrl) {
      URL.revokeObjectURL(abandonedUrl);
    }

    await nextTick();
    const iframe = iframes[next];
    if (!iframe) return;
    await new Promise<void>((resolve) => {
      iframe.addEventListener("load", () => resolve(), { once: true });
    });

    const scrollPosition = persistScrollPosition
      ? readScrollPosition(iframes[current])
      : undefined;

    if (scrollPosition) {
      iframe.contentWindow?.scrollTo(0, scrollPosition);
    }

    activeFrameIndex.value = next;
    hasError.value = false;
    lastRenderedContent = JSON.stringify(content);

    // Without a source, the previous frame leaves the DOM along with its document.
    setFrameUrl(current, undefined);

    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
    }
  } catch (error) {
    console.error(error);
    hasError.value = true;
  } finally {
    isRendering.value = false;
  }
}

function readScrollPosition(iframe: HTMLIFrameElement | null | undefined) {
  try {
    return iframe?.contentWindow?.scrollY;
  } catch {
    // The frame followed a link off the Panel's origin.
    return undefined;
  }
}

async function handleMessage({ data, source }: MessageEvent) {
  // Only the preview frames may save or navigate the Panel
  if (!source || !iframes.some((iframe) => iframe?.contentWindow === source)) {
    return;
  }

  if (data.type === "save") {
    panel.events.emit(`${panel.context}.save`);
    return;
  }

  if (data.type === "link") {
    if (!URL.canParse(data.href) || helpers.url.hasDangerousScheme(data.href)) {
      return;
    }

    const url = new URL(data.href);
    const site = new URL(panel.urls.site, window.location.origin);
    const basePath = site.pathname.replace(/\/$/, "");

    if (
      url.origin !== site.origin ||
      !`${url.pathname}/`.startsWith(`${basePath}/`)
    ) {
      window.open(data.href, "_blank", "noopener");
      return;
    }

    const sitePath = url.pathname.slice(basePath.length) || "/";

    if (
      ["assets", "media"].some((folder) => sitePath.startsWith(`/${folder}/`))
    ) {
      return;
    }

    // A fragment link loads the page, as saved, inside the preview instead of navigating the Panel.
    if (url.hash) {
      (source as Window).location.href = data.href;
      return;
    }

    // Strip Kirby path parameters, like the `tag:sky` in `notes/tag:sky`.
    const parts = sitePath
      .split("/")
      .filter((part) => part && !part.includes(":"));
    const locales = panel.languages.map((language) => language.code);

    if (parts[0] && locales.includes(parts[0])) {
      parts.shift();
    }

    const path =
      parts.length > 0 ? joinURL("/pages", parts.join("+")) : "/site";

    // Custom implementation of `panel.open` to avoid error notifications.
    try {
      panel.isLoading = true;
      const state = await panel.get(path);
      panel.set(state);
    } catch (error) {
      console.error(error);
    } finally {
      panel.isLoading = false;
    }
  }
}

function uppercaseFirst(string: string) {
  return string.charAt(0).toUpperCase() + string.slice(1);
}
</script>

<template>
  <k-section :label="label">
    <div slot="options" class="klp-flex klp-items-center klp-gap-2">
      <LicensingButtonGroup
        v-if="licenseStatus !== undefined"
        label="Kirby Live Preview"
        api-namespace="__live-preview__"
        :license-status="licenseStatus"
        pricing-url="https://kirby.tools/live-preview/buy"
      />

      <k-button-group layout="collapsed">
        <k-button
          v-for="device in DEVICE_PRESETS"
          :key="device"
          variant="filled"
          :theme="devicePreview === device ? 'blue' : undefined"
          size="xs"
          :title="uppercaseFirst(device)"
          :icon="
            device === 'mobile'
              ? 'mobile'
              : device === 'tablet'
                ? 'tablet'
                : 'display'
          "
          :style="{
            paddingInline: 'calc(var(--input-padding)*2)',
          }"
          @click="setDevicePreview(device)"
        />
      </k-button-group>

      <k-button
        variant="filled"
        size="xs"
        icon="open"
        :title="panel.t('open')"
        :disabled="!activeFrameUrl"
        @click="openPreviewInTab()"
      />
      <k-button
        variant="filled"
        size="xs"
        icon="live-preview-restart"
        :title="panel.t('johannschopplich.preview.restart')"
        @click="renderUnsavedContent()"
      />
    </div>

    <div
      ref="container"
      class="klp-grid klp-min-h-[55dvh] klp-rounded-[var(--input-rounded)]"
      :class="[
        isRendering && 'klp-pointer-events-none',
        activeFrameUrl &&
          !hasError &&
          !isInsetDevicePreview &&
          'klp-[box-shadow:var(--shadow-md)]',
        (!activeFrameUrl || hasError) &&
          'klp-border klp-border-dashed klp-border-[var(--preview-color-border)]',
        // Allow for the overflow shadow of an inset device preview.
        devicePreview && 'klp-relative klp-overflow-visible',
      ]"
      :style="{
        '--preview-color-border': _isKirby5
          ? 'light-dark(var(--color-gray-400),var(--color-border))'
          : 'var(--color-gray-400)',
        aspectRatio,
        height: aspectRatio ? 'auto' : containerHeight,
        maxWidth: '100%',
      }"
      data-theme="passive"
    >
      <template v-for="(src, index) in frameUrls">
        <iframe
          v-if="src"
          :key="index"
          :ref="(element) => (iframes[index] = element)"
          :src="src"
          class="klp-rounded-[var(--input-rounded)] klp-bg-[var(--input-color-back)]"
          :class="[
            (index !== activeFrameIndex || hasError) &&
              'klp-pointer-events-none klp-opacity-0',
            index === activeFrameIndex &&
              !hasError &&
              isInsetDevicePreview &&
              'klp-[box-shadow:var(--shadow-md)]',
          ]"
          :style="{
            gridArea: '1 / 1 / 2 / 2',
            ...(devicePreview
              ? previewIframeStyles
              : {
                  width: '100%',
                  height: '100%',
                  transform: 'none',
                }),
          }"
        />
      </template>
      <div
        v-if="hasError"
        class="klp-flex klp-items-center klp-justify-center"
        :style="{
          gridArea: '1 / 1 / 2 / 2',
        }"
      >
        <k-button
          variant="filled"
          theme="notice"
          icon="alert"
          :text="panel.t('johannschopplich.preview.error.render')"
          @click="
            renderUnsavedContent({
              persistScrollPosition: false,
            })
          "
        />
      </div>
    </div>

    <footer v-if="help" class="klp-mt-[var(--spacing-2)]">
      <k-text class="k-help" :html="help" />
    </footer>
  </k-section>
</template>
