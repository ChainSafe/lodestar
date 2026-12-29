"""One random change in a block."""

from specs import SLOTS


def mutate(r, block):
    """Walk down from the block to a random place and change what is there. The slot stays, so that no change makes both
    sides process thousands of empty slots."""
    node = block
    while True:
        if hasattr(node, "_FIELD_TYPES"):
            names = [name for name, _ in node._FIELD_TYPES if node is not block or name != "slot"]
            key = r.choices(names, [_weight(name, getattr(node, name)) for name in names])[0]
            child = getattr(node, key)
        else:
            key = r.randrange(len(node))
            child = node[key]

        if isinstance(child, (int, bytes)):
            new = _leaf(r, child)
        elif hasattr(child, "_FIELD_TYPES"):
            new = None
        else:
            bits = "Bit" in type(child).__name__ or any("Bit" in base.__name__ for base in type(child).__mro__)
            if type(child).LENGTH is None and (len(child) == 0 or r.random() < 0.35):
                new = _list(r, child, bits)
            elif bits:
                at = r.randrange(len(child))
                new = [bool(bit) != (index == at) for index, bit in enumerate(child)]
            else:
                new = None
        if new is None:
            node = child
        elif hasattr(node, "_FIELD_TYPES"):
            return setattr(node, key, new)
        else:
            node[key] = new
            return None


def _weight(name, value):
    if name == "body":
        return 30
    return 0.2 if hasattr(value, "ELEMENT_TYPE") and len(value) == 0 else 1


def _leaf(r, value):
    kind = type(value)
    if kind.__name__ == "Boolean":
        return kind(not value)
    if isinstance(value, bytes):
        choice = r.random()
        if choice < 0.3:
            return kind(bytes(len(value)) if choice < 0.2 else r.randbytes(len(value)))
        flipped = int.from_bytes(value, "big") ^ 1 << r.randrange(8 * len(value))
        return kind(flipped.to_bytes(len(value), "big"))
    number, top = int(value), kind.MAX_VALUE
    near = [max(0, number - 1), min(top, number + 1), min(top, number + SLOTS)]
    return kind(r.choice([*near, 0, top, number ^ 1 << r.randrange(kind.BITS), min(top, r.randrange(300))]))


def _list(r, value, bits):
    """An element less, one twice, two in the wrong order or a new one."""
    items = list(value)
    choice = r.random()
    at, other = (r.randrange(len(items)) for _ in range(2)) if items else (0, 0)
    if items and choice < 0.4:
        del items[at]
    elif items and choice < 0.7:
        items.insert(other, items[at])
    elif len(items) > 1 and choice < 0.9:
        items[at], items[other] = items[other], items[at]
    else:
        items.append(r.random() < 0.5 if bits else type(value).ELEMENT_TYPE())
    return items[: type(value).LIMIT]
