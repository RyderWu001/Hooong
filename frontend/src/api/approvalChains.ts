import axios from './client'

export interface ChainSlot {
  name: string
  order: number
  roles: string[]
}

export interface ApprovalChainsData {
  /** 目前生效的關卡（自訂過的用自訂，否則用預設） */
  chains: Record<string, ChainSlot[]>
  /** 程式內建的預設關卡，「還原預設」用 */
  defaults: Record<string, ChainSlot[]>
  /** 目前使用自訂關卡的表單類型 */
  custom: string[]
  /** 各表單類型已有的簽核筆數；大於 0 時既有關卡的名稱與順序受保護 */
  signatureCounts: Record<string, number>
}

export function getApprovalChains() {
  return axios.get<{ success: boolean; data: ApprovalChainsData }>('/approval-chains').then(r => r.data.data)
}

export function saveApprovalChain(formType: string, slots: { name: string; roles: string[] }[]) {
  return axios.put(`/approval-chains/${formType}`, { slots })
}

export function resetApprovalChain(formType: string) {
  return axios.delete(`/approval-chains/${formType}`)
}
