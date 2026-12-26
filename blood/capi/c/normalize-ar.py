"""Sets the date, user and group of every member of an ar archive to 0, so that two builds of the same
objects give the same bytes. The member names, sizes and contents are not changed."""
import sys

path = sys.argv[1]
data = bytearray(open(path, "rb").read())
if data[:8] != b"!<arch>\n":
    sys.exit(f"{path}: not an ar archive")
offset = 8
while offset + 60 <= len(data):
    size = int(data[offset + 48 : offset + 58].decode().strip())
    data[offset + 16 : offset + 28] = b"0".ljust(12)
    data[offset + 28 : offset + 34] = b"0".ljust(6)
    data[offset + 34 : offset + 40] = b"0".ljust(6)
    offset += 60 + size + (size & 1)
open(path, "wb").write(data)
