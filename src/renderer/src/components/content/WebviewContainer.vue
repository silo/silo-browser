<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useGroupsStore } from '@renderer/stores/groups'
import { useUiStore } from '@renderer/stores/ui'
import { focusPage, useWebviewRegistry } from '@renderer/composables/useWebviewRegistry'
import { getNotificationInjectionScript } from '@renderer/utils/notification-injection'
import { usePageMessages } from '@renderer/composables/usePageMessages'
import type { TabItem } from '@renderer/types'

const props = defineProps<{
  tab: TabItem
  isActive: boolean
}>()

const groupsStore = useGroupsStore()
const uiStore = useUiStore()
const { registerMain, unregisterMain } = useWebviewRegistry()
const webviewRef = ref<Electron.WebviewTag | null>(null)

const partition = computed(() => `persist:silo-group-${props.tab.groupId}`)
// The home URL is loaded once. Changing it later (Edit tab navigates itself, folder sync doesn't)
// must not navigate an open page away: a half-written message would be lost.
const initialUrl = props.tab.url
const webviewPreload = window.api.webviewPreloadPath

const effectiveUserAgent = computed(() => {
  const group = groupsStore.findGroup(props.tab.groupId)
  return props.tab.userAgent || group?.userAgent || uiStore.defaultUserAgent || undefined
})

const handleFaviconUpdated = ((e: Event) => {
  const evt = e as Event & { favicons: string[] }
  if (evt.favicons?.length > 0) {
    const tab = groupsStore.findTab(props.tab.id)
    if (tab) {
      tab.iconUrl = evt.favicons[0]
    }
  }
}) as EventListener

const handleDidNavigate = ((e: Event) => {
  const evt = e as Event & { url: string }
  groupsStore.setTabCurrentUrl(props.tab.id, evt.url)
  groupsStore.setTabCapture(props.tab.id, undefined)
}) as EventListener

const handleDidNavigateInPage = ((e: Event) => {
  const evt = e as Event & { url: string }
  groupsStore.setTabCurrentUrl(props.tab.id, evt.url)
}) as EventListener

const handleTitleUpdated = ((e: Event) => {
  const evt = e as Event & { title: string }
  groupsStore.setTabCurrentTitle(props.tab.id, evt.title)
}) as EventListener

const handleIpcMessage = ((e: Event) => {
  const evt = e as Event & { channel: string; args: unknown[] }
  if (evt.channel === 'notification') {
    groupsStore.incrementNotification(props.tab.id)
  } else if (evt.channel === 'notification-click') {
    groupsStore.activateTab(props.tab.id)
  } else if (evt.channel === 'zoom-change') {
    applyWebviewZoom(evt.args?.[0] as string, props.tab.id)
  } else if (evt.channel === 'silo:open-external' && evt.args?.[0]) {
    window.api.openExternal(evt.args[0] as string)
  } else {
    handleCommonIpc(evt.channel, evt.args)
  }
}) as EventListener

// Camera / mic state, back / forward keys and held ⌘ — same for main and pop-up tabs
const handleCommonIpc = usePageMessages(
  () => webviewRef.value,
  (capture) => groupsStore.setTabCapture(props.tab.id, capture)
)

function handleDidStartLoading(): void {
  groupsStore.setTabLoading(props.tab.id, true)
}

function handleDidStopLoading(): void {
  groupsStore.setTabLoading(props.tab.id, false)
}

// A new document (or a crashed one) can't still be capturing
function resetCapture(): void {
  groupsStore.setTabCapture(props.tab.id, undefined)
}

const handleDidFailLoad = ((e: Event) => {
  const evt = e as Event & { errorDescription: string }
  console.error(`Webview failed to load [${props.tab.name}]:`, evt.errorDescription)
}) as EventListener

const handleMediaStartedPlaying = (() => {
  groupsStore.setTabAudioPlaying(props.tab.id, true)
}) as EventListener

const handleMediaPaused = (() => {
  groupsStore.setTabAudioPlaying(props.tab.id, false)
}) as EventListener

const handleUpdateTargetUrl = ((e: Event) => {
  const evt = e as Event & { url: string }
  if (evt.url) {
    uiStore.setHoveredLinkUrl(evt.url)
  } else {
    uiStore.clearHoveredLinkUrl()
  }
}) as EventListener

function applyWebviewZoom(direction: string, tabId: string): void {
  const wv = webviewRef.value
  if (!wv) return
  const newLevel = wv.getZoomLevel() + (direction === 'in' ? 0.5 : -0.5)
  wv.setZoomLevel(newLevel)
  groupsStore.setTabZoomLevel(tabId, newLevel)
}

function setNotifEnabled(enabled: boolean): void {
  const wv = webviewRef.value
  if (!wv) return
  wv.executeJavaScript(`window.__siloNotifEnabled = ${enabled}`).catch(() => {})
}

// A tab opened for the first time takes keyboard focus once its page is there (App.vue focuses
// pages that already exist)
let firstDomReady = true

const handleDomReady = (() => {
  const wv = webviewRef.value
  if (!wv) return
  if (firstDomReady) {
    firstDomReady = false
    if (props.isActive) focusPage(wv)
  }
  const enabled = props.tab.notificationsEnabled
  wv.executeJavaScript(getNotificationInjectionScript(enabled, props.tab.id)).catch(() => {})
  if (props.tab.isMuted) wv.setAudioMuted(true)
  wv.setZoomLevel(props.tab.zoomLevel ?? 0)
  if (effectiveUserAgent.value) wv.setUserAgent(effectiveUserAgent.value)
}) as EventListener

watch(
  () => props.tab.notificationsEnabled,
  (enabled) => {
    setNotifEnabled(enabled)
  }
)

watch(
  () => props.tab.isMuted,
  (muted) => {
    const wv = webviewRef.value
    if (wv) wv.setAudioMuted(muted)
  }
)

watch(effectiveUserAgent, (ua) => {
  const wv = webviewRef.value
  if (!wv) return
  try {
    wv.setUserAgent(ua ?? '')
  } catch {
    // setUserAgent throws if webContents is not yet attached — ignore, dom-ready will catch it
  }
})

onMounted(() => {
  const wv = webviewRef.value
  if (!wv) return

  registerMain(props.tab.id, wv)

  wv.addEventListener('page-favicon-updated', handleFaviconUpdated)
  wv.addEventListener('did-navigate', handleDidNavigate)
  wv.addEventListener('did-navigate-in-page', handleDidNavigateInPage)
  wv.addEventListener('page-title-updated', handleTitleUpdated)
  wv.addEventListener('ipc-message', handleIpcMessage)
  wv.addEventListener('did-fail-load', handleDidFailLoad)
  wv.addEventListener('media-started-playing', handleMediaStartedPlaying)
  wv.addEventListener('media-paused', handleMediaPaused)
  wv.addEventListener('dom-ready', handleDomReady)
  wv.addEventListener('update-target-url', handleUpdateTargetUrl)
  wv.addEventListener('did-start-loading', handleDidStartLoading)
  wv.addEventListener('did-stop-loading', handleDidStopLoading)
  wv.addEventListener('render-process-gone', resetCapture)
})

onUnmounted(() => {
  unregisterMain(props.tab.id)
  // Unloaded (asleep / removed): no call or spinner can outlive the webview
  groupsStore.setTabCapture(props.tab.id, undefined)
  groupsStore.setTabLoading(props.tab.id, false)
  const wv = webviewRef.value
  if (!wv) return

  wv.removeEventListener('page-favicon-updated', handleFaviconUpdated)
  wv.removeEventListener('did-navigate', handleDidNavigate)
  wv.removeEventListener('did-navigate-in-page', handleDidNavigateInPage)
  wv.removeEventListener('page-title-updated', handleTitleUpdated)
  wv.removeEventListener('ipc-message', handleIpcMessage)
  wv.removeEventListener('did-fail-load', handleDidFailLoad)
  wv.removeEventListener('media-started-playing', handleMediaStartedPlaying)
  wv.removeEventListener('media-paused', handleMediaPaused)
  wv.removeEventListener('dom-ready', handleDomReady)
  wv.removeEventListener('update-target-url', handleUpdateTargetUrl)
  wv.removeEventListener('did-start-loading', handleDidStartLoading)
  wv.removeEventListener('did-stop-loading', handleDidStopLoading)
  wv.removeEventListener('render-process-gone', resetCapture)
})
</script>

<template>
  <div
    :class="[
      'absolute inset-0',
      isActive ? 'z-10 visible' : uiStore.keepBackgroundTabsRendered ? 'z-0 visible' : 'z-0 invisible'
    ]"
  >
    <webview
      ref="webviewRef"
      :src="initialUrl"
      :partition="partition"
      :preload="webviewPreload"
      :data-tab-id="tab.id"
      :useragent="effectiveUserAgent"
      class="w-full h-full"
      allowpopups
      webpreferences="backgroundThrottling=no"
    />
  </div>
</template>
