import { create } from 'zustand'
import { APPROVAL_CHAINS, type ApprovalSlot } from '../constants/approvalChains'
import { getApprovalChains } from '../api/approvalChains'

/**
 * 目前生效的簽核關卡。
 *
 * 初始值是程式內建的預設關卡，讓畫面第一次繪製就有內容；載入成功後換成後端回傳的
 * （可能是管理員自訂的）關卡。讀取失敗時維持預設，簽核畫面不會因此壞掉。
 */
interface ApprovalChainStore {
  chains: Record<string, ApprovalSlot[]>
  loaded: boolean
  load: (force?: boolean) => Promise<void>
}

let inflight: Promise<void> | null = null

export const useApprovalChainStore = create<ApprovalChainStore>((set, get) => ({
  chains: APPROVAL_CHAINS,
  loaded: false,
  load: async (force = false) => {
    if (!force && get().loaded) return
    if (inflight && !force) return inflight
    inflight = getApprovalChains()
      .then(data => set({ chains: data.chains as unknown as Record<string, ApprovalSlot[]>, loaded: true }))
      .catch(() => { /* 維持預設關卡 */ })
      .finally(() => { inflight = null })
    return inflight
  },
}))
