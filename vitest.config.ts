import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

const sharedDefine = {
  __DEPLOY_VERSION__: JSON.stringify('test-version'),
  __DEPLOY_BRANCH__: JSON.stringify('test'),
  __DEPLOY_COMMIT_URL__: JSON.stringify(''),
  __DEPLOY_AUDIT_HISTORY_URL__: JSON.stringify(''),
}

const JSDOM_UNIT_TESTS = [
  'tests/unit/**/*.test.tsx',
  'tests/unit/**/*.jsdom.pbt.test.ts',
  'tests/unit/use*.test.ts',
  'tests/unit/accountSession.test.ts',
  'tests/unit/dataProtection.test.ts',
  'tests/unit/deletionSafety.test.ts',
  'tests/unit/driveEntries-cancellation.test.ts',
  'tests/unit/driveEntries.test.ts',
  'tests/unit/localFolderStorage.test.ts',
  'tests/unit/passkeyAccountName.test.ts',
  'tests/unit/passkeys.test.ts',
  'tests/unit/secureLocalData.test.ts',
  'tests/unit/serendipitySeen.test.ts',
  'tests/unit/share.test.ts',
  'tests/unit/storageAdapter.test.ts',
  'tests/unit/syncQueue.pbt.test.ts',
  'tests/unit/syncQueue.test.ts',
  'tests/unit/tabSession.test.ts',
  'tests/unit/tabSync.test.ts',
]

// Files with top-level vi.mock() factories on shared modules or fake-indexeddb
// globals that can collide when workers are reused across files.
const ISOLATED_NODE_TESTS = [
  'tests/unit/clientCrypto.pbt.test.ts',
  'tests/unit/databaseUpgrade.test.ts',
  'tests/unit/databaseUpgradeV4.test.ts',
  'tests/unit/diaryCache.test.ts',
  'tests/unit/drive-handlers.test.ts',
  'tests/unit/drive.test.ts',
  'tests/unit/encryptedLocalStore.test.ts',
  'tests/unit/entryMutation.pbt.test.ts',
  'tests/unit/s3Backup.test.ts',
  'tests/unit/s3EntryStatusModel.pbt.test.ts',
  'tests/unit/s3Settings.test.ts',
  'tests/unit/secureDrafts.pbt.test.ts',
  'tests/unit/secureDrafts.test.ts',
]

const ISOLATED_JSDOM_TESTS = [
  'tests/unit/accountSession.test.ts',
  'tests/unit/authUx.test.tsx',
  'tests/unit/dataProtection.test.ts',
  'tests/unit/deletionSafety.test.ts',
  'tests/unit/demoMode.test.tsx',
  'tests/unit/deviceUnlockNotice.test.tsx',
  'tests/unit/diaryConflict.jsdom.pbt.test.ts',
  'tests/unit/diaryFolderSettings.test.tsx',
  'tests/unit/diaryWrites.jsdom.pbt.test.ts',
  'tests/unit/driveSaveRttModel.jsdom.pbt.test.ts',
  'tests/unit/editorConflictModel.jsdom.pbt.test.ts',
  'tests/unit/entryEditorDraftCleanup.test.tsx',
  'tests/unit/entryEditorFontPreload.test.tsx',
  'tests/unit/entryEditorS3Polling.test.tsx',
  'tests/unit/footerLinks.test.tsx',
  'tests/unit/googleCredentialRecovery.test.tsx',
  'tests/unit/googleFirstSetup.test.tsx',
  'tests/unit/localFolderMode.test.tsx',
  'tests/unit/passkeyAccountName.test.ts',
  'tests/unit/passkeySettings.test.tsx',
  'tests/unit/searchBar.test.tsx',
  'tests/unit/secureLocalData.test.ts',
  'tests/unit/serendipitySeen.test.ts',
  'tests/unit/settingsModalS3.test.tsx',
  'tests/unit/storageAdapter.test.ts',
  'tests/unit/syncQueue.pbt.test.ts',
  'tests/unit/syncQueue.test.ts',
  'tests/unit/tabSession.test.ts',
  'tests/unit/tabSync.test.ts',
  'tests/unit/useAuth.test.ts',
  'tests/unit/useDiary.integration.test.ts',
  'tests/unit/useDiary.test.ts',
  'tests/unit/useDiarySocket.test.ts',
  'tests/unit/useDiaryWriteRecovery.test.ts',
  'tests/unit/useDrivePreferences.test.ts',
  'tests/unit/useHolidays.test.ts',
  'tests/unit/useMilestones.test.ts',
  'tests/unit/useRevisions.test.ts',
  'tests/unit/useS3Backfill.test.ts',
  'tests/unit/useTfIdfSearch.test.ts',
]

export default defineConfig({
  plugins: [react()],
  define: sharedDefine,
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit-node',
          environment: 'node',
          globals: true,
          isolate: false,
          include: ['tests/unit/**/*.test.ts'],
          exclude: ['tests/unit/codeSplitting.test.ts', ...JSDOM_UNIT_TESTS, ...ISOLATED_NODE_TESTS],
        },
      },
      {
        extends: true,
        test: {
          name: 'unit-node-isolated',
          environment: 'node',
          globals: true,
          include: ISOLATED_NODE_TESTS,
        },
      },
      {
        extends: true,
        test: {
          name: 'unit-jsdom',
          environment: 'jsdom',
          globals: true,
          isolate: false,
          setupFiles: ['tests/unit/setupJsdom.ts'],
          include: JSDOM_UNIT_TESTS,
          exclude: ISOLATED_JSDOM_TESTS,
        },
      },
      {
        extends: true,
        test: {
          name: 'unit-jsdom-isolated',
          environment: 'jsdom',
          globals: true,
          include: ISOLATED_JSDOM_TESTS,
        },
      },
    ],
  },
})
