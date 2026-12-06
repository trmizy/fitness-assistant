import { api } from "./api";
import type { PtWalletContractsView } from "../pages/pt/ptWalletContracts.utils";

/**
 * FH-9 - tiền của PT theo từng hợp đồng (chỉ đọc). Tách file riêng để không đụng api.ts dùng chung.
 * Axios instance `api` đã tự mang header xác thực và base URL.
 */
export const ptWalletContractsService = {
  async get(): Promise<PtWalletContractsView> {
    const { data } = await api.get("/me/pt-wallet/contracts");
    return (data?.data ?? data) as PtWalletContractsView;
  },
};
