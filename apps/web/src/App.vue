<script setup lang="ts">
import { NConfigProvider, NDialogProvider, NGlobalStyle, NMessageProvider, zhCN, dateZhCN } from 'naive-ui'
import AdminLayout from './layouts/AdminLayout.vue'
import FeedbackBridge from './layouts/FeedbackBridge.vue'
import { useThemeMode } from './lib/theme'

const { theme } = useThemeMode()
const themeOverrides = { common: { primaryColor: '#2563eb', primaryColorHover: '#3b82f6', primaryColorPressed: '#1d4ed8', primaryColorSuppl: '#3b82f6' } }
</script>

<template>
  <n-config-provider :theme="theme" :theme-overrides="themeOverrides" :locale="zhCN" :date-locale="dateZhCN">
    <n-global-style />
    <n-dialog-provider>
      <n-message-provider placement="top">
        <feedback-bridge />
        <admin-layout />
      </n-message-provider>
    </n-dialog-provider>
  </n-config-provider>
</template>
