// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface IGlobalSpotVault {
    function internalTransfer(
        address from,
        address to,
        address token,
        uint256 amount,
        uint256 fee
    ) external;
}

/// @title SpotExchange
/// @notice Matching engine for the Spot Orderbook protocol.
/// @dev
/// - Verifies EIP-712 signatures for Maker and Taker orders.
/// - Enforces price constraints and tracks filled makerAmount per order hash.
/// - Calls GlobalSpotVault to move user balances and accumulate protocol fees.
contract SpotExchange is Ownable {
    using ECDSA for bytes32;

    /// @notice EIP-712 domain separator.
    bytes32 public immutable DOMAIN_SEPARATOR;
    /// @notice Typehash for the SpotOrder struct.
    bytes32 public constant SPOT_ORDER_TYPEHASH = keccak256("SpotOrder(address maker,address makerToken,address takerToken,uint256 makerAmount,uint256 takerAmount,uint256 expiry,uint256 salt,uint8 timeInForce)");
    /// @notice Fee rate constants: 0.2% = 20 / 10000.
    uint256 public constant FEE_NUMERATOR = 20;
    uint256 public constant FEE_DENOMINATOR = 10000;

    /// @notice GlobalSpotVault used for balance movements.
    /// @dev Set once by owner after deployment to avoid constructor circular dependency.
    IGlobalSpotVault public vault;
    /// @notice Addresses allowed to call `settleTradesBatch`.
    mapping(address => bool) public isOperator;
    /// @notice Tracks cumulative filled makerAmount per order hash.
    mapping(bytes32 => uint256) public filledAmount;
    event OperatorSet(address indexed account, bool allowed);

    /// @notice Emitted once per maker fill that settles. A skipped row emits nothing.
    /// @dev `fillId` is the off-chain `settlement_fills.id`. The contract copies it through and does not check it.
    event TradeSettled(address indexed maker, address indexed taker, bytes32 makerOrderHash, bytes32 takerOrderHash, address makerToken, address takerToken, uint256 makerAmount, uint256 takerAmount, uint256 makerFee, uint256 takerFee, uint256 fillId);

    /// @notice Emitted when the vault is set.  
    event VaultSet(address indexed vault);

    error NotOperator();
    error InsufficientGas();
    error OrderExpired();
    error MakerPriceInvalid();
    error TakerPriceInvalid();
    error MakerOverfilled();
    error TakerOverfilled();
    error TokenPairMismatch();
    error InvalidAddress();
    error VaultNotSet();
    error VaultAlreadySet();

    struct SpotOrder {
        address maker;
        address makerToken;
        address takerToken;
        uint256 makerAmount;
        uint256 takerAmount;
        uint256 expiry;
        uint256 salt;
        uint8 timeInForce;
    }

    struct Fulfillment {
        uint256 takerAmount;
        uint256 makerAmount;
        /// @notice Off-chain `settlement_fills.id`. Echoed on `TradeSettled` when this fill settles.
        uint256 fillId;
    }

    struct TradeSettlement {
        SpotOrder takerOrder;
        bytes takerSignature;
        SpotOrder[] makerOrders;
        bytes[] makerSignatures;
        Fulfillment[] fulfillments;
    }

    modifier onlyOperator() {
        if (!isOperator[msg.sender]) revert NotOperator();
        _;
    }

    constructor() Ownable(msg.sender) {
        uint256 chainId;
        assembly {
            chainId := chainid()
        }
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes("SpotExchange")),
                keccak256(bytes("1")),
                chainId,
                address(this)
            )
        );
    }

    /// @notice Sets the GlobalSpotVault address. 
    /// @dev Needed to avoid deployment-time circular dependency with the vault constructor.
    function setVault(address vault_) external onlyOwner {
        vault = IGlobalSpotVault(vault_);
        emit VaultSet(vault_);
    }

    /// @notice Grant or revoke operator rights to call `settleTradesBatch`.
    function setOperator(address account, bool allowed) external onlyOwner {
        isOperator[account] = allowed;
        emit OperatorSet(account, allowed);
    }

    /// @notice Settle each row on its own. A failing row is skipped. Returns how many rows succeeded.
    /// @dev Each row is a call back into this contract, so a revert undoes only that row.
    ///      An out-of-gas call reverts the whole transaction, which forces gas estimation high enough for the inner call.
    function settleTradesBatch(TradeSettlement[] calldata settlements) external onlyOperator returns (uint256 succeeded) {
        uint256 length = settlements.length;
        for (uint256 i; i < length; ) {
            uint256 gasBefore = gasleft();
            (bool ok,) = address(this).call(abi.encodeCall(this.settleTrade, (settlements[i])));
            if (ok) {
                unchecked {
                    ++succeeded;
                }
            } else if (gasleft() < gasBefore / 64) {
                // EIP-150 keeps 1/64 of the gas for the caller. That little remaining means the inner call ran out of gas, not that the order was rejected.
                // An out-of-gas call has no revert data, so report this case directly.
                revert InsufficientGas();
            }
            unchecked {
                ++i;
            }
        }
    }

    /// @dev External so a revert rolls back only this row. Callable only by this contract.
    function settleTrade(TradeSettlement calldata settlement) external {
        if (msg.sender != address(this)) revert NotOperator();
        _settleTrades(
            settlement.takerOrder,
            settlement.takerSignature,
            settlement.makerOrders,
            settlement.makerSignatures,
            settlement.fulfillments
        );
    }

    /// @notice Settles one taker order against its maker orders.
    /// @dev Reverts on a bad row. `settleTradesBatch` catches that revert and continues.
    function _settleTrades(
        SpotOrder calldata takerOrder,
        bytes calldata takerSignature,
        SpotOrder[] calldata makerOrders,
        bytes[] calldata makerSignatures,
        Fulfillment[] calldata fulfillments
    ) internal {
        uint256 length = makerOrders.length;
        require(length == makerSignatures.length && length == fulfillments.length, "length mismatch");

        // Verify taker signature and expiry.
        _verifyOrder(takerOrder, takerSignature);

        // Sum actual maker/taker amounts for the taker-side price check.
        uint256 totalMakerAmount;
        uint256 totalTakerAmount;

        bytes32 takerHash = _hashOrder(takerOrder);

        for (uint256 i; i < length; ) {
            SpotOrder calldata makerOrder = makerOrders[i];
            Fulfillment calldata f = fulfillments[i];

            // Verify maker signature and expiry.
            _verifyOrder(makerOrder, makerSignatures[i]);

            // Verify token pair matches.
            if (makerOrder.makerToken != takerOrder.takerToken || makerOrder.takerToken != takerOrder.makerToken) {
                revert TokenPairMismatch();
            }

            // Validate fill against remaining makerAmount.
            bytes32 makerHash = _hashOrder(makerOrder);
            uint256 prevFilled = filledAmount[makerHash];
            uint256 newFilled = prevFilled + f.makerAmount;
            if (newFilled > makerOrder.makerAmount) revert MakerOverfilled();
            filledAmount[makerHash] = newFilled;

            // Price constraint for this maker using its own fulfillment.
            // Cross-multiply to avoid division: takerAmount / makerAmount >= order.takerAmount / order.makerAmount.
            if (f.takerAmount * makerOrder.makerAmount < f.makerAmount * makerOrder.takerAmount) {
                revert MakerPriceInvalid();
            }

            totalMakerAmount += f.makerAmount;
            totalTakerAmount += f.takerAmount;

            // Taker fee: on takerToken they receive. Maker fee: on makerToken they receive.
            uint256 takerFee = (f.takerAmount * FEE_NUMERATOR) / FEE_DENOMINATOR;
            uint256 makerFee = (f.makerAmount * FEE_NUMERATOR) / FEE_DENOMINATOR;

            // Maker gives makerToken to taker.
            vault.internalTransfer(
                makerOrder.maker,
                takerOrder.maker,
                makerOrder.makerToken,
                f.makerAmount - makerFee,
                makerFee
            );

            // Taker gives takerToken to maker.
            vault.internalTransfer(
                takerOrder.maker,
                makerOrder.maker,
                takerOrder.makerToken,
                f.takerAmount - takerFee,
                takerFee
            );

            emit TradeSettled(
                makerOrder.maker,
                takerOrder.maker,
                makerHash,
                takerHash,
                makerOrder.makerToken,
                takerOrder.makerToken,
                f.makerAmount,
                f.takerAmount,
                makerFee,
                takerFee,
                f.fillId
            );

            unchecked {
                ++i;
            }
        }

        // Verify taker fill stays within the order's makerAmount.
        uint256 prevTakerFilled = filledAmount[takerHash];
        uint256 newTakerFilled = prevTakerFilled + totalTakerAmount;
        if (newTakerFilled > takerOrder.makerAmount) revert TakerOverfilled();
        filledAmount[takerHash] = newTakerFilled;

        // Price constraint for the taker order using aggregated actual amounts.
        if (totalMakerAmount * takerOrder.makerAmount < totalTakerAmount * takerOrder.takerAmount) {
            revert TakerPriceInvalid();
        }
    }

    /// @notice Computes the EIP-712 struct hash for a SpotOrder.
    function _hashOrder(SpotOrder calldata order) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    SPOT_ORDER_TYPEHASH,
                    order.maker,
                    order.makerToken,
                    order.takerToken,
                    order.makerAmount,
                    order.takerAmount,
                    order.expiry,
                    order.salt,
                    order.timeInForce
                )
            );
    }

    /// @notice Verifies an order's signature and expiry.
    function _verifyOrder(SpotOrder calldata order, bytes calldata signature) internal view {
        if (block.timestamp > order.expiry) revert OrderExpired();
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, _hashOrder(order)));
        address recovered = digest.recover(signature);
        require(recovered == order.maker, "bad sig");
    }
}

