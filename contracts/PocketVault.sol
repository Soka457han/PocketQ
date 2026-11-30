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
///
/// v2 adds phone keys. Key 0 is the master key: the ML-DSA-87 key the parent's
/// account registered on chain, kept offline. Each parent's phone (and the demo
/// website) gets its own ML-DSA-87 key, added by a signed AddPhone command. The
/// vault stores only the key's hash; the phone sends the key with each command.
/// A lost phone is switched off with RemovePhone, signed by any other key.
/// Phones can't withdraw or change the daily allowance, and a phone's bonus is
/// capped at one day's allowance: those stay with the master key.
contract PocketVault {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);

    enum Op { AddShop, RemoveShop, SetAllowance, Bonus, Freeze, Unfreeze, Withdraw, AddPhone, RemovePhone }

    struct Phone { bytes32 keyHash; string name; bool active; }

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
    /// Phone keys by id (1, 2, ...). Id 0 is the master key and is never stored here.
    mapping(uint256 => Phone) public phones;
    uint256 public phoneCount;

    event Deposited(address indexed from, uint256 amount);
    event Bought(address indexed shop, uint256 amount, string item);
    event Command(Op indexed op, address indexed shop, uint256 amount, uint256 indexed keyId, uint256 nonce);
    event PhoneAdded(uint256 indexed id, string name, uint256 byKeyId);
    event PhoneRemoved(uint256 indexed id, uint256 byKeyId);

    error NotSpender();
    error Frozen();
    error ShopNotApproved(address shop);
    error OverAllowance(uint256 amount, uint256 left);
    error ParentKeyNotRegistered();
    error ParentKeyNotProven();
    error BadParentSignature();
    error TransferFailed();
    error UnknownKey();
    error MasterKeyOnly();
    error BonusTooBig();
    error BadPhone();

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

    /// The exact bytes a parent key signs for a command. `dataHash` is keccak256 of the command's extra data
    /// (empty except for AddPhone), and `keyId` says which key signs, so a signature can't be moved to another key.
    function commandMessage(Op op, address shop, uint256 amount, uint256 keyId, bytes32 dataHash, uint256 nonce_)
        public view returns (bytes memory)
    {
        return abi.encodePacked("PocketQ:command:v2", block.chainid, address(this), uint8(op), shop, amount, keyId, dataHash, nonce_);
    }

    /// What a new phone's key signs to prove it holds the key it is being added with.
    function joinMessage(bytes32 keyHash, uint256 nonce_) public view returns (bytes memory) {
        return abi.encodePacked("PocketQ:join:v2", block.chainid, address(this), keyHash, nonce_);
    }

    /// Every phone, active or removed, for the parent page.
    function phoneList() external view returns (string[] memory names, bytes32[] memory keyHashes, bool[] memory active) {
        uint256 c = phoneCount;
        names = new string[](c); keyHashes = new bytes32[](c); active = new bool[](c);
        for (uint256 i = 0; i < c; i++) {
            Phone storage p = phones[i + 1];
            (names[i], keyHashes[i], active[i]) = (p.name, p.keyHash, p.active);
        }
    }

    /// The ML-DSA-87 public key that must have signed: the registered master key for key 0, or the phone key
    /// the caller sent, which must hash to an active phone's stored hash.
    function signerKey(uint256 keyId, bytes calldata pubkey) public view returns (bytes memory) {
        if (keyId == 0) {
            (bool registered,, bytes memory master, bool proven) = PQC_KEYS.pqcKeyStatus(parent);
            if (!registered || master.length == 0) revert ParentKeyNotRegistered();
            if (!proven) revert ParentKeyNotProven();
            return master;
        }
        Phone storage p = phones[keyId];
        if (!p.active || keccak256(pubkey) != p.keyHash) revert UnknownKey();
        return pubkey;
    }

    /// Anyone may relay a parent command (the agent, the parent, a bot): what
    /// authorises it is a parent key's ML-DSA-87 signature, not who sends it.
    /// `data` is used by AddPhone only: abi.encode(bytes newKey, string name, bytes newKeySignature).
    function command(Op op, address shop, uint256 amount, uint256 keyId, bytes calldata pubkey, bytes calldata signature, bytes calldata data) external {
        uint256 n = nonce;
        if (!PQC_VERIFY.pqcVerify(signerKey(keyId, pubkey), signature, commandMessage(op, shop, amount, keyId, keccak256(data), n))) {
            revert BadParentSignature();
        }
        if (keyId != 0 && (op == Op.SetAllowance || op == Op.Withdraw)) revert MasterKeyOnly();
        if (keyId != 0 && op == Op.Bonus && amount > dailyAllowance) revert BonusTooBig();
        nonce = n + 1;
        emit Command(op, shop, amount, keyId, n);

        if (op == Op.AddShop) approvedShop[shop] = true;
        else if (op == Op.RemoveShop) approvedShop[shop] = false;
        else if (op == Op.SetAllowance) dailyAllowance = amount;
        else if (op == Op.Bonus) { bonus = amount; bonusDay = today(); }
        else if (op == Op.Freeze) frozen = true;
        else if (op == Op.Unfreeze) frozen = false;
        else if (op == Op.Withdraw) {
            (bool ok,) = payable(shop).call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else if (op == Op.AddPhone) _addPhone(data, keyId, n);
        else if (op == Op.RemovePhone) {
            if (amount == 0 || !phones[amount].active) revert BadPhone();
            phones[amount].active = false;
            emit PhoneRemoved(amount, keyId);
        }
    }

    function _addPhone(bytes calldata data, uint256 byKeyId, uint256 n) internal {
        (bytes memory newKey, string memory name, bytes memory newSig) = abi.decode(data, (bytes, string, bytes));
        bytes32 h = keccak256(newKey);
        // The new phone proves it holds the key, so nobody can add a key they don't control.
        if (newKey.length == 0 || bytes(name).length > 32 || !PQC_VERIFY.pqcVerify(newKey, newSig, joinMessage(h, n))) revert BadPhone();
        uint256 id = ++phoneCount;
        phones[id] = Phone(h, name, true);
        emit PhoneAdded(id, name, byKeyId);
    }
}
