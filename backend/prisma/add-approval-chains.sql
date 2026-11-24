-- 簽核流程可由管理員自訂：新增 ApprovalChainSlot 資料表。
--
-- 只新增資料表與索引，不會修改或刪除任何既有資料，可重複執行（IF NOT EXISTS）。
-- 沒有執行這段 SQL 時，系統會沿用程式內建的預設關卡，行為與先前完全相同。
-- 某表單類型在這張表沒有任何列時，也一律使用預設關卡。

CREATE TABLE IF NOT EXISTS "ApprovalChainSlot" (
  "id"        SERIAL PRIMARY KEY,
  "formType"  TEXT        NOT NULL,
  "slotOrder" INTEGER     NOT NULL,
  "name"      TEXT        NOT NULL,
  "roles"     TEXT[]      NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedBy" INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS "ApprovalChainSlot_formType_slotOrder_key"
  ON "ApprovalChainSlot" ("formType", "slotOrder");
CREATE UNIQUE INDEX IF NOT EXISTS "ApprovalChainSlot_formType_name_key"
  ON "ApprovalChainSlot" ("formType", "name");
