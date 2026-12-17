"""Make the small HDF5 and GRIB2 files that test/skyweather.test.js reads.

    pip install h5py eccodes numpy
    python3 test/fixtures/make_skyweather_fixtures.py

skyweather.h5: laid out like a GOES-R L2 file (HDF5 1.8 format: superblock 2, chunks indexed by
a version 1 B-tree, shuffle + deflate), with more than 8 datasets and attributes so the links and
attributes are stored densely. skyweather.grib2: two GFS-like messages packed the way GFS is
(complex packing with spatial differencing), the second with a bitmap.
"""
import os
import numpy as np
import h5py
import eccodes

HERE = os.path.dirname(os.path.abspath(__file__))

with h5py.File(os.path.join(HERE, 'skyweather.h5'), 'w', libver=('v108', 'v108')) as f:
    f.attrs['title'] = np.bytes_('sky weather test fixture')   # fixed length, as in GOES files
    for i in range(10):
        f.attrs[f'attr_{i}'] = np.int32(i * 7)
    y, x = np.mgrid[0:50, 0:70]
    ht = f.create_dataset('HT', data=(x * 100 + y).astype(np.uint16), chunks=(16, 16),
                          shuffle=True, compression='gzip', compression_opts=6, fillvalue=65535)
    ht.attrs['scale_factor'] = np.float32(0.5)
    ht.attrs['add_offset'] = np.float32(-10)
    ht.attrs['_FillValue'] = np.uint16(65535)
    f.create_dataset('x', data=(np.arange(70) * 3 - 100).astype(np.int16))
    for i in range(10):
        f.create_dataset(f'extra_{i}', data=np.full((4,), i, dtype=np.int8))
    proj = f.create_dataset('goes_imager_projection', data=np.int32(-2147483647))
    proj.attrs['longitude_of_projection_origin'] = np.float64(-75.0)

def grib_message(out, values, bitmap=False, order=2):
    h = eccodes.codes_grib_new_from_samples('GRIB2')
    for key, value in [('Ni', 12), ('Nj', 9),
                       ('latitudeOfFirstGridPointInDegrees', 2.0), ('longitudeOfFirstGridPointInDegrees', 0.0),
                       ('latitudeOfLastGridPointInDegrees', 0.0), ('longitudeOfLastGridPointInDegrees', 2.75),
                       ('iDirectionIncrementInDegrees', 0.25), ('jDirectionIncrementInDegrees', 0.25),
                       ('discipline', 0), ('parameterCategory', 6), ('parameterNumber', 1),
                       ('bitsPerValue', 16), ('decimalScaleFactor', 1)]:
        eccodes.codes_set(h, key, value)
    if bitmap:
        eccodes.codes_set(h, 'bitmapPresent', 1)
        eccodes.codes_set(h, 'missingValue', 9999)
    # Pack simply first, then switch to complex packing and pack again: the sample cannot
    # take complex packing directly
    eccodes.codes_set_values(h, values)
    eccodes.codes_set(h, 'packingType', 'grid_complex_spatial_differencing')
    eccodes.codes_set(h, 'orderOfSpatialDifferencing', order)
    eccodes.codes_set_values(h, values)
    eccodes.codes_write(h, out)
    eccodes.codes_release(h)

j, i = np.mgrid[0:9, 0:12]
field = (j * 12 + i) % 101 + 0.5
holes = field.copy()
holes[(j + i) % 5 == 0] = 9999
with open(os.path.join(HERE, 'skyweather.grib2'), 'wb') as out:
    grib_message(out, field.ravel().astype(float), order=2)
    grib_message(out, holes.ravel().astype(float), bitmap=True, order=1)
