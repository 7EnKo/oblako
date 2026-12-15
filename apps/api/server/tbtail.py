# -*- coding: utf-8 -*-
"""
Оглавление архивов по кускам: zip (включая zip64), rar (4 и 5), 7z.
Ни один из разборов не тянет архив целиком: читаются хвост, начало и
заголовки записей, а данные записей пропускаются.
"""
import lzma
import os

TAIL_BYTES = 300 * 1024
MAX_CD = 6 * 1024 * 1024
MAX_ITEMS = 500
MAX_7Z_HEADER = 32 * 1024 * 1024

TEXTS = {'txt', 'md', 'markdown', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'css', 'scss', 'less',
         'html', 'htm', 'json', 'csv', 'xml', 'yml', 'yaml', 'ini', 'cfg', 'conf', 'log', 'sh', 'bash',
         'bat', 'sql', 'svelte', 'vue', 'java', 'c', 'h', 'cpp', 'hpp', 'go', 'rs', 'php', 'rb', 'toml',
         'env', 'patch', 'diff', 'srt', 'vtt'}


class Reader:
    """Файл читаем кусками: у службы — по сети, у себя — с диска."""

    def __init__(self, fetch, size=0):
        self._fetch = fetch
        self._size = int(size or 0)
        self.asked = 0          # сколько байт спросили — видно в записи

    @property
    def size(self):
        if not self._size:
            _b, total = self._fetch(0, 0)
            self._size = int(total or 0)
        return self._size

    def read(self, first, last=None):
        if last is None:
            last = first
        first = max(0, int(first))
        last = int(last)
        if last < first:
            return b''
        body, total = self._fetch(first, last)
        if total and not self._size:
            self._size = int(total)
        self.asked += len(body or b'')
        return body or b''

    def tail(self, n):
        s = self.size
        if not s:
            raise ValueError('размер файла не удалось узнать')
        n = min(int(n), s)
        return self.read(s - n, s - 1)

    def head(self, n):
        return self.read(0, int(n) - 1)


def local_reader(path):
    """Тот же слой поверх файла на диске."""
    size = os.path.getsize(path)

    def fetch(first, last):
        first = max(0, int(first))
        last = min(int(last), size - 1)
        if last < first:
            return b'', size
        with open(path, 'rb') as fh:
            fh.seek(first)
            return fh.read(last - first + 1), size

    return Reader(fetch, size)


def _item(nm, size, csize=0, method=0, off=0):
    return {'name': nm, 'size': int(size or 0), 'csize': int(csize or 0), 'method': int(method or 0),
            'off': int(off or 0), 'text': os.path.splitext(nm)[1].lstrip('.').lower() in TEXTS}


# ---------------- zip ----------------

def _zip_name(raw, flags):
    """Имя записи: в новых архивах — utf-8, в старых — в кодировке системы."""
    if flags & 0x800:
        return raw.decode('utf-8', 'replace')
    try:
        return raw.decode('utf-8')
    except Exception:
        pass
    for enc in ('cp866', 'cp1251', 'cp437'):
        try:
            return raw.decode(enc)
        except Exception:
            continue
    return raw.decode('utf-8', 'replace')


def _zip64_extra(extra, csize, usize, lho):
    """Настоящие числа вместо одних единиц лежат в добавочном поле записи."""
    p = 0
    while p + 4 <= len(extra):
        eid = int.from_bytes(extra[p:p + 2], 'little')
        esize = int.from_bytes(extra[p + 2:p + 4], 'little')
        body = extra[p + 4:p + 4 + esize]
        p += 4 + esize
        if eid != 0x0001:
            continue
        q = 0
        if usize == 0xFFFFFFFF and q + 8 <= len(body):
            usize = int.from_bytes(body[q:q + 8], 'little'); q += 8
        if csize == 0xFFFFFFFF and q + 8 <= len(body):
            csize = int.from_bytes(body[q:q + 8], 'little'); q += 8
        if lho == 0xFFFFFFFF and q + 8 <= len(body):
            lho = int.from_bytes(body[q:q + 8], 'little'); q += 8
    return csize, usize, lho


def _zip64_eocd(tail, rd, total):
    """Хвост архива больше 4 ГБ: настоящие числа — в отдельной записи zip64."""
    loc = tail.rfind(b'PK\x06\x07')
    if loc < 0 or loc + 20 > len(tail):
        raise ValueError('zip64: метка записи не найдена')
    off = int.from_bytes(tail[loc + 8:loc + 16], 'little')
    base = total - len(tail)
    rec = b''
    if base <= off and off + 56 <= total:
        rec = tail[off - base:off - base + 56]
    if len(rec) < 56 or rec[:4] != b'PK\x06\x06':
        rec = rd.read(off, off + 55)
    if len(rec) < 56 or rec[:4] != b'PK\x06\x06':
        raise ValueError('zip64: запись не прочитана')
    cnt = int.from_bytes(rec[32:40], 'little')
    cd_size = int.from_bytes(rec[40:48], 'little')
    cd_off = int.from_bytes(rec[48:56], 'little')
    return cnt, cd_size, cd_off


def idx_zip(rd):
    """Оглавление zip: читаем только хвост и оглавление."""
    total = rd.size
    tail = rd.tail(TAIL_BYTES)
    i = tail.rfind(b'PK\x05\x06')
    if i < 0:
        raise ValueError('оглавление в хвосте не найдено')
    cnt = int.from_bytes(tail[i + 10:i + 12], 'little')
    cd_size = int.from_bytes(tail[i + 12:i + 16], 'little')
    cd_off = int.from_bytes(tail[i + 16:i + 20], 'little')
    if cd_off == 0xFFFFFFFF or cd_size == 0xFFFFFFFF or cnt == 0xFFFF:
        cnt, cd_size, cd_off = _zip64_eocd(tail, rd, total)
    if not cd_size or cd_size == 0xFFFFFFFF:
        raise ValueError('оглавление пустое')
    if cd_size > MAX_CD:
        raise ValueError('оглавление слишком большое')
    base = total - len(tail)
    if 0 <= cd_off - base and cd_off + cd_size <= total:
        cd = tail[cd_off - base:cd_off - base + cd_size]
    else:
        cd = rd.read(cd_off, cd_off + cd_size - 1)
    if len(cd) < cd_size:
        raise ValueError('оглавление прочиталось не целиком')
    items = []
    p = 0
    while len(items) < MAX_ITEMS:
        p = cd.find(b'PK\x01\x02', p)
        if p < 0 or p + 46 > len(cd):
            break
        flags = int.from_bytes(cd[p + 8:p + 10], 'little')
        method = int.from_bytes(cd[p + 10:p + 12], 'little')
        csize = int.from_bytes(cd[p + 20:p + 24], 'little')
        usize = int.from_bytes(cd[p + 24:p + 28], 'little')
        nlen = int.from_bytes(cd[p + 28:p + 30], 'little')
        elen = int.from_bytes(cd[p + 30:p + 32], 'little')
        clen = int.from_bytes(cd[p + 32:p + 34], 'little')
        lho = int.from_bytes(cd[p + 42:p + 46], 'little')
        raw = cd[p + 46:p + 46 + nlen]
        extra = cd[p + 46 + nlen:p + 46 + nlen + elen]
        p = p + 46 + nlen + elen + clen
        if csize == 0xFFFFFFFF or usize == 0xFFFFFFFF or lho == 0xFFFFFFFF:
            csize, usize, lho = _zip64_extra(extra, csize, usize, lho)
        nm = _zip_name(raw, flags)
        if nm.endswith('/'):
            continue
        items.append(_item(nm, usize, csize, method, lho))
    if not items:
        raise ValueError('записей не видно')
    return total, items, sum(x['size'] for x in items)


# ---------------- rar ----------------

RAR4_SIG = b'Rar!\x1a\x07\x00'
RAR5_SIG = b'Rar!\x1a\x07\x01\x00'


def _vint(b, p):
    v = 0
    sh = 0
    while p < len(b):
        c = b[p]
        p += 1
        v |= (c & 0x7F) << sh
        if not (c & 0x80):
            return v, p
        sh += 7
        if sh > 63:
            break
    raise ValueError('число не прочитано')


def _rar4_items(rd):
    """RAR 4: идём по заголовкам, данные записей пропускаем."""
    total = rd.size
    pos = 7
    items = []
    while pos + 11 <= total and len(items) < MAX_ITEMS:
        first = rd.read(pos, pos + 10)
        if len(first) < 11:
            break
        htype = first[2]
        flags = int.from_bytes(first[3:5], 'little')
        hsize = int.from_bytes(first[5:7], 'little')
        long_block = bool(flags & 0x8000)
        add = int.from_bytes(first[7:11], 'little') if long_block else 0
        if hsize < 7 or hsize > 4 * 1024 * 1024:
            break
        if htype == 0x7B:
            break
        if htype == 0x74:
            h = rd.read(pos, pos + hsize - 1)
            b = h[11:] if long_block else h[7:]
            if len(b) < 25:
                break
            up = int.from_bytes(b[4:8], 'little')
            method = b[18]
            nsize = int.from_bytes(b[19:21], 'little')
            noff = 21
            if flags & 0x400:
                up = up | (int.from_bytes(b[29:33], 'little') << 32)
                noff = 29
            nm = _zip_name(b[noff:noff + nsize], 0x800)
            if nm:
                items.append(_item(nm, up, add, method, pos))
        nxt = pos + hsize + add
        if nxt <= pos:
            break
        pos = nxt
    if not items:
        raise ValueError('записей RAR не видно')
    return total, items, sum(x['size'] for x in items)


def _rar5_items(rd):
    """RAR 5: заголовки длиннее и с переменными числами, порядок тот же."""
    total = rd.size
    pos = 8
    items = []
    while pos + 6 <= total and len(items) < MAX_ITEMS:
        first = rd.read(pos, pos + 24)
        if len(first) < 6:
            break
        try:
            hsize, p1 = _vint(first, 4)
        except ValueError:
            break
        if hsize <= 0 or hsize > 8 * 1024 * 1024:
            break
        vsz = p1 - 4
        h = rd.read(pos, pos + 4 + vsz + hsize - 1)
        if len(h) < 4 + vsz + 2:
            break
        p = 4 + vsz
        try:
            htype, p = _vint(h, p)
            flags, p = _vint(h, p)
            extra = 0
            data = 0
            if flags & 0x0001:
                extra, p = _vint(h, p)
            if flags & 0x0002:
                data, p = _vint(h, p)
            if htype == 5:
                break
            if htype == 2:
                fflags, p = _vint(h, p)
                usize, p = _vint(h, p)
                _attrib, p = _vint(h, p)
                if fflags & 0x0002:
                    p += 4
                if fflags & 0x0004:
                    p += 4
                _comp, p = _vint(h, p)
                _host, p = _vint(h, p)
                nsize, p = _vint(h, p)
                nm = h[p:p + nsize].decode('utf-8', 'replace')
                if nm and not (fflags & 0x0001 and nm.endswith('/')):
                    items.append(_item(nm, usize, data, 0, pos))
        except (ValueError, IndexError):
            break
        nxt = pos + 4 + vsz + hsize + data
        if nxt <= pos:
            break
        pos = nxt
    if not items:
        raise ValueError('записей RAR не видно')
    return total, items, sum(x['size'] for x in items)


def idx_rar(rd):
    head = rd.head(16)
    if head.startswith(RAR5_SIG):
        return _rar5_items(rd)
    if head.startswith(RAR4_SIG):
        return _rar4_items(rd)
    raise ValueError('это не RAR')


# ---------------- 7z ----------------

def _bits(data, n):
    out = []
    for i in range(n):
        byte = data[i >> 3] if (i >> 3) < len(data) else 0
        out.append(bool(byte & (1 << (i & 7))))
    return out


def _7z_skip_crc(b, p, n):
    if p >= len(b):
        return p
    all_def = b[p]
    p += 1
    if all_def:
        return p + 4 * n
    bits = _bits(b[p:p + ((n + 7) // 8)], n)
    p += (n + 7) // 8
    return p + 4 * sum(1 for x in bits if x)


def _7z_read_folders(b, p, num):
    """Папки (потоки сжатия): способ, свойства и связи между кодеками."""
    folders = []
    for _ in range(num):
        num_coders, p = _vint(b, p)
        coders = []
        total_in = 0
        total_out = 0
        for _c in range(num_coders):
            if p >= len(b):
                raise ValueError('папка 7z обрезана')
            fl = b[p]
            p += 1
            idsize = fl & 0x0F
            cid = b[p:p + idsize]
            p += idsize
            nin = 1
            nout = 1
            if fl & 0x10:
                nin, p = _vint(b, p)
                nout, p = _vint(b, p)
            if fl & 0x20:
                psize, p = _vint(b, p)
                cid = cid + b[p:p + psize]
                p += psize
            coders.append((cid, nin, nout))
            total_in += nin
            total_out += nout
        binds = []
        for _i in range(total_out - 1):
            i1, p = _vint(b, p)
            i2, p = _vint(b, p)
            binds.append((i1, i2))
        packed = []
        if total_out > 1:
            nps = total_in - len(binds)
            for _i in range(nps):
                v, p = _vint(b, p)
                packed.append(v)
        else:
            packed = [0]
        folders.append({'coders': coders, 'binds': binds, 'packed': packed, 'out': total_out})
    return folders, p


def _7z_folder_size(folder, sizes):
    """Размер папки — размер того её выхода, что ни с чем не связан."""
    used = set(x[0] for x in folder['binds'])
    idx = [i for i in range(folder['out']) if i not in used]
    if not idx:
        idx = [folder['out'] - 1]
    vals = [sizes[i] for i in idx if i < len(sizes)]
    return max(vals) if vals else 0


def _7z_streams(b, p):
    """Основные и дополнительные потоки: где лежат, сколько весят."""
    info = {'pack_sizes': [], 'unpack_sizes': [], 'folder_sizes': [], 'sub': []}
    while p < len(b):
        t = b[p]
        p += 1
        if t == 0x00:
            break
        if t == 0x06:                       # где лежат сжатые потоки
            _pack_pos, p = _vint(b, p)
            num_pack, p = _vint(b, p)
            while p < len(b):
                tt = b[p]
                p += 1
                if tt == 0x00:
                    break
                if tt == 0x09:
                    for _i in range(num_pack):
                        v, p = _vint(b, p)
                        info['pack_sizes'].append(v)
                elif tt == 0x0A:
                    p = _7z_skip_crc(b, p, num_pack)
                else:
                    raise ValueError('непонятный раздел упаковки 7z')
        elif t == 0x07:                     # как распаковано
            tt = b[p]
            p += 1
            if tt != 0x0B:
                raise ValueError('непонятный раздел распаковки 7z')
            num_folders, p = _vint(b, p)
            external = b[p]
            p += 1
            if external:
                raise ValueError('7z: папки лежат отдельно')
            folders, p = _7z_read_folders(b, p, num_folders)
            while p < len(b):
                tt = b[p]
                p += 1
                if tt == 0x00:
                    break
                if tt == 0x0C:
                    for f in folders:
                        vals = []
                        for _i in range(f['out']):
                            v, p = _vint(b, p)
                            vals.append(v)
                        info['unpack_sizes'].append(vals)
                        info['folder_sizes'].append(_7z_folder_size(f, vals))
                elif tt == 0x0A:
                    p = _7z_skip_crc(b, p, num_folders)
                else:
                    raise ValueError('непонятный раздел распаковки 7z')
            info['folders'] = folders
        elif t == 0x08:                     # сколько записей в каждой папке
            counts = [1] * max(1, len(info.get('folders') or []))
            sizes = []
            while p < len(b):
                tt = b[p]
                p += 1
                if tt == 0x00:
                    break
                if tt == 0x0D:
                    counts = []
                    for _i in range(len(info.get('folders') or [])):
                        v, p = _vint(b, p)
                        counts.append(v)
                elif tt == 0x09:
                    for ci in range(len(counts)):
                        part = []
                        for _i in range(max(0, counts[ci] - 1)):
                            v, p = _vint(b, p)
                            part.append(v)
                        sizes.append(part)
                elif tt == 0x0A:
                    p = _7z_skip_crc(b, p, sum(counts))
                else:
                    raise ValueError('непонятный раздел записей 7z')
            info['sub'] = (counts, sizes)
        else:
            raise ValueError('непонятный раздел 7z')
    return info, p


def _7z_unpack_list(info):
    """Размер каждой записи по порядку."""
    counts, sizes = (info.get('sub') or (None, None))
    folders = info.get('folder_sizes') or []
    if counts is None:
        counts = [1] * len(folders)
    out = []
    for fi, fsz in enumerate(folders):
        c = counts[fi] if fi < len(counts) else 1
        part = sizes[fi] if sizes and fi < len(sizes) else []
        if c <= 1:
            out.append(fsz)
            continue
        rest = fsz - sum(part)
        out.extend(part)
        out.append(max(0, rest))
    return out


def _7z_names(rd, start, size):
    """Настоящий заголовок 7z: либо сразу за начальным, либо сжатый."""
    enc = rd.read(start, start + size - 1)
    if not enc:
        raise ValueError('заголовок 7z не прочитан')
    if enc[0] == 0x17:
        info, _p = _7z_streams(enc, 1)
        packed = info.get('pack_sizes') or []
        folder = (info.get('folders') or [None])[0]
        if not packed or not folder or len(folder['coders']) != 1:
            raise ValueError('7z: сжатый заголовок не разобрать')
        cid = folder['coders'][0][0]
        csize = packed[0]
        raw = rd.read(start, start + csize - 1)
        if cid[:1] == b'\x03':                     # LZMA
            props = cid[1:6]
            if len(props) < 5:
                raise ValueError('7z: свойства сжатия обрезаны')
            lc = props[0] % 9
            lp = (props[0] // 9) % 5
            pb = props[0] // 45
            dic = int.from_bytes(props[1:5], 'little')
            filt = [{'id': lzma.FILTER_LZMA1, 'dict_size': max(4096, dic), 'lc': lc, 'lp': lp, 'pb': pb}]
            data = lzma.decompress(raw, format=lzma.FORMAT_RAW, filters=filt)
        else:
            raise ValueError('7z: заголовок сжат не тем способом')
        return data
    return enc


def idx_7z(rd):
    """Оглавление 7z: читаем начало файла и заголовок, данные пропускаем."""
    head = rd.head(32)
    if not head.startswith(b'7z\xbc\xaf\x27\x1c'):
        raise ValueError('это не 7z')
    off = int.from_bytes(head[12:20], 'little')
    size = int.from_bytes(head[20:28], 'little')
    if not size or size > MAX_7Z_HEADER:
        raise ValueError('7z: заголовок не найден')
    b = _7z_names(rd, 32 + off, size)
    if b[:1] != b'\x01':
        raise ValueError('7z: заголовок не разобран')
    p = 1
    names = []
    info = {'unpack_sizes': [], 'folder_sizes': []}
    empty_stream = []
    empty_file = []
    while p < len(b):
        t = b[p]
        p += 1
        if t == 0x00:
            break
        if t == 0x02:                       # добавочные свойства архива
            while p < len(b) and b[p] != 0x00:
                _pid = b[p]
                p += 1
                ln, p = _vint(b, p)
                p += ln
            p += 1
        elif t == 0x03:
            info, p = _7z_streams(b, p)
        elif t == 0x04:
            info, p = _7z_streams(b, p)
        elif t == 0x05:                     # перечень записей
            num, p = _vint(b, p)
            while p < len(b):
                pt = b[p]
                p += 1
                if pt == 0x00:
                    break
                ln, p = _vint(b, p)
                data = b[p:p + ln]
                p += ln
                if pt == 0x0E:
                    empty_stream = _bits(data, num)
                elif pt == 0x0F:
                    empty_file = _bits(data, num)
                elif pt == 0x11:
                    txt = data.decode('utf-16-le', 'replace')
                    names = [x for x in txt.split('\x00') if x]
        else:
            raise ValueError('непонятный раздел заголовка 7z')
    sizes = _7z_unpack_list(info)
    items = []
    si = 0
    for i in range(len(names)):
        nm = names[i]
        empty = empty_stream[i] if i < len(empty_stream) else False
        if empty:
            is_file = empty_file[i] if i < len(empty_file) else False
            if not is_file:
                continue
            items.append(_item(nm, 0))
            continue
        sz = sizes[si] if si < len(sizes) else 0
        si += 1
        items.append(_item(nm, sz))
    if not items:
        raise ValueError('записей 7z не видно')
    return rd.size, items, sum(x['size'] for x in items)


def idx_archive(rd, name=''):
    """Что за упаковка — по первым байтам; разбираем только заголовки."""
    head = rd.head(16)
    if head[:2] == b'PK':
        return 'zip', idx_zip(rd)
    if head.startswith(RAR4_SIG) or head.startswith(RAR5_SIG):
        return 'rar', idx_rar(rd)
    if head.startswith(b'7z\xbc\xaf\x27\x1c'):
        return '7z', idx_7z(rd)
    raise ValueError('упаковка не опознана')
