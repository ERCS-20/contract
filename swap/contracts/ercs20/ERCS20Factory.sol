// SPDX-License-Identifier: MIT
pragma solidity 0.8.18;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/security/Pausable.sol";

import "@uniswap/v3-periphery/contracts/libraries/TransferHelper.sol";

import "./ERCS20.sol";

/// @title ERCS20Factory
/// @notice Factory contract for deploying and tracking ERCS20 (Equity Request for Comments - Stock 20) instances.
/// @dev
/// - Owner can pause/unpause new deployments.
/// - Each deployment records the new token address.
/// - Includes owner-only rescue functions for native quote asset and ERC20 held by this factory.
contract ERCS20Factory is Pausable, Ownable {

    /// @notice Registry of contracts created by this factory.
    mapping(address => bool) public ercs20s;
    /// @notice Maps symbol string to the ERCS20 token address created for that symbol (zero if unused).
    mapping(string => address) public symbols;

    /// @notice Emitted when a new ERCS20 pair-like token contract is initialized.
    /// @dev `name` and `symbol` are not indexed, so the original strings stay in the log data.
    /// @param ercs20 The ERCS20 token address.
    /// @param name ERC20 name stored on the new token.
    /// @param symbol Uppercased ERC20 symbol stored on the new token.
    /// @param decimals ERC20 decimals of the new token.
    /// @param totalSupply Initial token supply.
    /// @param usdcSeedAmount Initial quote-side reserve seed.
    /// @param founderAmount Tokens bought with the call's value and sent to `newOwner`. Zero when no value is sent.
    event PairCreated(address indexed ercs20, string name, string symbol, uint8 decimals, uint256 totalSupply, uint256 usdcSeedAmount, uint256 founderAmount);

    /// @notice Deploys a new ERCS20 token contract and transfers its ownership.
    /// @param name ERC20 name for the new token.
    /// @param symbol ERC20 symbol for the new token (ASCII a-z normalized to uppercase for uniqueness and on-chain symbol).
    /// @param totalSupply Initial token supply minted to the ERCS20 contract itself.
    /// @param usdcAmount Initial quote-side reserve seed (USDC-chain native asset side in implementation).
    /// @param newOwner Address that receives ownership of the new ERCS20 contract.
    /// @dev `msg.value` buys tokens from the new pool. The tokens are forwarded to `newOwner`.
    function create(string memory name, string memory symbol, uint256 totalSupply, uint256 usdcAmount, address newOwner) external payable whenNotPaused {
        symbol = _toUpper(symbol);
        require(symbols[symbol] == address(0), "ERCS20Factory: SYMBOL_EXISTS");

        ERCS20 ercs20 = new ERCS20(name, symbol, totalSupply, usdcAmount);
        symbols[symbol] = address(ercs20);
        ercs20.transferOwnership(newOwner);
        ercs20s[address(ercs20)] = true;

        uint256 founderAmount;
        if (msg.value > 0) {
            uint256 beforeBalance = ercs20.balanceOf(address(this));
            ercs20.buy{value: msg.value}(0, block.timestamp);
            founderAmount = ercs20.balanceOf(address(this)) - beforeBalance;
            ercs20.transfer(newOwner, founderAmount);
        }

        emit PairCreated(address(ercs20), name, symbol, ercs20.decimals(), totalSupply, usdcAmount, founderAmount);
    }

    /// @dev Uppercases ASCII letters a-z only; other bytes unchanged.
    function _toUpper(string memory s) private pure returns (string memory) {
        bytes memory b = bytes(s);
        for (uint256 i = 0; i < b.length; ++i) {
            uint8 c = uint8(b[i]);
            if (c >= 0x61 && c <= 0x7a) {
                b[i] = bytes1(c - 0x20);
            }
        }
        return string(b);
    }

    /// @notice Pauses factory creation operations.
    /// @dev Only callable by owner while not paused.
    function pause() external virtual whenNotPaused onlyOwner {
        _pause();
    }

    /// @notice Unpauses factory creation operations.
    /// @dev Only callable by owner while paused.
    function unpause() external virtual whenPaused onlyOwner {
        _unpause();
    }

    /// @notice Transfers native quote asset held by this factory.
    /// @dev Owner-only rescue/administrative function.
    /// @param to Recipient address.
    /// @param amount Amount of native quote asset to transfer.
    function safeTransferETH(address to, uint256 amount) external onlyOwner {
        TransferHelper.safeTransferETH(to, amount);
    }

    /// @notice Transfers ERC20 tokens held by this factory.
    /// @dev Owner-only rescue/administrative function.
    /// @param token ERC20 token address.
    /// @param to Recipient address.
    /// @param amount Amount of tokens to transfer.
    function safeTransfer(address token, address to, uint256 amount) external onlyOwner {
        TransferHelper.safeTransfer(token, to, amount);
    }

}