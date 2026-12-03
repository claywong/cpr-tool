import type { DialogApi, MessageApi } from 'naive-ui'

/**
 * 全局反馈（提示与确认弹窗）。
 * Naive UI 的 useDialog / useMessage 只能在 Provider 内调用，
 * 由 FeedbackBridge 组件在 Provider 内登记，其余代码（含 store）通过本模块使用。
 *
 * @author wangzhong
 */
let dialogApi: DialogApi | null = null
let messageApi: MessageApi | null = null

export function registerFeedback(dialog: DialogApi, message: MessageApi): void {
  dialogApi = dialog
  messageApi = message
}

export const notify = {
  success: (text: string) => messageApi?.success(text),
  error: (text: string) => messageApi?.error(text, { duration: 6000, closable: true }),
  info: (text: string) => messageApi?.info(text),
  warning: (text: string) => messageApi?.warning(text, { duration: 5000 }),
}

interface ConfirmOptions {
  title?: string
  content: string
  positiveText?: string
  negativeText?: string
  danger?: boolean
}

/** 弹出确认框。点确定返回 true，取消或关闭返回 false。 */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  const api = dialogApi
  if (!api) return Promise.resolve(false)
  return new Promise((resolve) => {
    const show = opts.danger ? api.warning : api.info
    show({
      title: opts.title ?? '请确认',
      content: opts.content,
      positiveText: opts.positiveText ?? '继续',
      negativeText: opts.negativeText ?? '取消',
      maskClosable: false,
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
    })
  })
}
