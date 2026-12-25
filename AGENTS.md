# Orbix Contracts

Solidity / Hardhat 仓库。四个产品线各自是独立工程：

- `spot/`
- `perps/`
- `swap/`
- `pools/`

改某个产品时，先读该目录下的 `AGENTS.md` 和 `README.md`。`perps/` 与 `pools/` 使用 Hardhat + viem。

前端 ABI 在 `web/lib/contracts/`。合约接口变更后，同步 ABI 与地址，不要只改一边。
