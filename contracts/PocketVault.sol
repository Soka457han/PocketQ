// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// QoreChain precompiles (active on the qorechain-diana testnet).
/// Interface and addresses as in qorechain/build-before-qday workshop-2 (QDayVault).
interface IQorePQC {
    /// ML-DSA-87 (FIPS 204) verification: 2592-byte key, 4627-byte signature.
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external view returns (bool valid);

    /// The ML-DSA-87 key an account registered on chain.
    function pqcKeyStatus(address account)
        external view returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven);
}

/// @title PocketVault
/// @notice A kid's pocket money, spent by an AI agent. The agent can only buy
/// from shops the parent approved, only up to today's allowance. Every rule
/// change is a parent command signed with the parent's ML-DSA-87 key, which is
/// read from the chain's key registry and checked here by the pqcVerify
/// precompile. A forged "mom says OK", a stolen secp256k1 key or a jailbroken
/// agent cannot add a shop, raise the allowance or move money anywhere else.
contract PocketVault {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);

    enum Op { AddShop, RemoveShop, SetAllowance, Bonus, Freeze, Unfreeze, Withdraw }

    /// The QoreChain account whose registered ML-DSA-87 key signs every command.
    address public immutable parent;
    /// The only caller allowed to buy: the account the agent's linked key acts for.
    address public immutable spender;

    mapping(address => bool) public approvedShop;
    uint256 public dailyAllowance;
    /// Extra allowance for one day only (e.g. a birthday), set by a Bonus command.
    uint256 public bonus;
    uint256 public bonusDay;
    uint256 public spentToday;
    uint256 public spentDay;
    bool public frozen;
    /// Increases with every command, so a signed command works once.
    uint256 public nonce;

    event Deposited(address indexed from, uint256 amount);
    event Bought(address indexed shop, uint256 amount, string item);
    event Command(Op indexed op, address indexed shop, uint256 amount, uint256 nonce);

    error NotSpender();
    error Frozen();
    error ShopNotApproved(address shop);
    error OverAllowance(uint256 amount, uint256 left);
    error ParentKeyNotRegistered();
    error ParentKeyNotProven();
    error BadParentSignature();
    error TransferFailed();

    constructor(address parent_, address spender_, uint256 dailyAllowance_) payable {
        parent = parent_;
        spender = spender_;
        dailyAllowance = dailyAllowance_;
        if (msg.value > 0) emit Deposited(msg.sender, msg.value);
    }

    receive() external payable {
        emit Deposited(msg.sender, msg.value);
    }

    function today() public view returns (uint256) {
        return block.timestamp / 1 days;
    }

    /// What the agent may still spend today.
    function leftToday() public view returns (uint256) {
        uint256 d = today();
        uint256 cap = dailyAllowance + (bonusDay == d ? bonus : 0);
        uint256 spent = spentDay == d ? spentToday : 0;
        return spent >= cap ? 0 : cap - spent;
    }

    /// The agent buys something for the kid.
    function buy(address payable shop, uint256 amount, string calldata item) external {
        if (msg.sender != spender) revert NotSpender();
        if (frozen) revert Frozen();
        if (!approvedShop[shop]) revert ShopNotApproved(shop);
        uint256 left = leftToday();
        if (amount > left) revert OverAllowance(amount, left);

        uint256 d = today();
        spentToday = (spentDay == d ? spentToday : 0) + amount;
        spentDay = d;
        emit Bought(shop, amount, item);
        (bool ok,) = shop.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// The exact bytes the parent signs for a command.
    function commandMessage(Op op, address shop, uint256 amount, uint256 nonce_) public view returns (bytes memory) {
        return abi.encodePacked("PocketQ:command:v1", block.chainid, address(this), uint8(op), shop, amount, nonce_);
    }

    /// Anyone may relay a parent command (the agent, the parent, a bot): what
    /// authorises it is the parent's ML-DSA-87 signature, not who sends it.
    function command(Op op, address shop, uint256 amount, bytes calldata mldsaSignature) external {
        (bool registered,, bytes memory pubkey, bool proven) = PQC_KEYS.pqcKeyStatus(parent);
        if (!registered || pubkey.length == 0) revert ParentKeyNotRegistered();
        if (!proven) revert ParentKeyNotProven();

        uint256 n = nonce;
        if (!PQC_VERIFY.pqcVerify(pubkey, mldsaSignature, commandMessage(op, shop, amount, n))) {
            revert BadParentSignature();
        }
        nonce = n + 1;
        emit Command(op, shop, amount, n);

        if (op == Op.AddShop) approvedShop[shop] = true;
        else if (op == Op.RemoveShop) approvedShop[shop] = false;
        else if (op == Op.SetAllowance) dailyAllowance = amount;
        else if (op == Op.Bonus) { bonus = amount; bonusDay = today(); }
        else if (op == Op.Freeze) frozen = true;
        else if (op == Op.Unfreeze) frozen = false;
        else if (op == Op.Withdraw) {
            (bool ok,) = payable(shop).call{value: amount}("");
            if (!ok) revert TransferFailed();
        }
    }
}
