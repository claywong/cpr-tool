import { computed, ref } from 'vue'
import { darkTheme, useOsTheme } from 'naive-ui'

/**
 * 主题模式：auto 跟随系统，light / dark 为手动选择，保存在 localStorage。
 *
 * @author wangzhong
 */
type Mode = 'auto' | 'light' | 'dark'
const KEY = 'cprToolTheme'
const mode = ref<Mode>((localStorage.getItem(KEY) as Mode | null) ?? 'auto')

export function useThemeMode() {
  const os = useOsTheme()
  const isDark = computed(() => (mode.value === 'auto' ? os.value === 'dark' : mode.value === 'dark'))
  const theme = computed(() => (isDark.value ? darkTheme : null))
  function toggle(): void {
    mode.value = isDark.value ? 'light' : 'dark'
    localStorage.setItem(KEY, mode.value)
  }
  return { isDark, theme, toggle }
}
