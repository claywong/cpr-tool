<script setup lang="ts">
import { useDialog, useMessage } from 'naive-ui'
import { registerFeedback } from '../lib/feedback'

// 在 Provider 内登记全局提示与确认框，供 store 等非组件代码使用
registerFeedback(useDialog(), useMessage())
</script>

<template><span /></template>
