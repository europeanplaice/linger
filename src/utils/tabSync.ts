export type TabSyncEvent =
  | { type: 'AUTH_CHANGED'; id: string; account: string | null; persisted?: boolean }
  | { type: 'DIARY_UPDATED'; date: string }
  | { type: 'DIARY_REMOVED'; date: string }
  | { type: 'EDITING_STATE'; tabId: string; date: string | null }
  | { type: 'EDITOR_LOCK_RELEASE_REQUEST'; tabId: string; date: string }
  | { type: 'MILESTONES_UPDATED' };

const CHANNEL_NAME = 'linger_tab_sync';

let channelInstance: BroadcastChannel | null = null;

function getChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return null;
  }
  if (!channelInstance) {
    try {
      channelInstance = new BroadcastChannel(CHANNEL_NAME);
    } catch {
      channelInstance = null;
    }
  }
  return channelInstance;
}

export function broadcastMessage(event: TabSyncEvent): void {
  const channel = getChannel();
  if (channel) {
    channel.postMessage(event);
  }
}

export function subscribeTabSync(handler: (event: TabSyncEvent) => void): () => void {
  const channel = getChannel();
  if (!channel) {
    return () => {};
  }

  const listener = (e: MessageEvent<TabSyncEvent>) => {
    if (!e.data || typeof e.data !== 'object' || !('type' in e.data)) return;
    if (e.data.type === 'EDITOR_LOCK_RELEASE_REQUEST'
      && (typeof e.data.tabId !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.data.date))) return;
    handler(e.data);
  };

  channel.addEventListener('message', listener);

  return () => {
    channel.removeEventListener('message', listener);
  };
}
