import numpy as np, sys
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid
out=sys.argv[1]; W,H,N=2457,3328,60
rng=np.random.default_rng(1)
yy,xx=np.mgrid[0:H,0:W].astype(np.float32)
base=np.clip(1-((xx/W)**2+((yy-H/2)/(H/2))**2),0,1)
frames=[]
for z in range(N):
    f=base*2600+400+300*np.sin(xx/37+z*0.3)*np.cos(yy/53)+rng.normal(0,40,(H,W))
    frames.append(np.clip(f,0,4095).astype(np.uint16))
px=np.stack(frames)
meta=FileMetaDataset(); meta.MediaStorageSOPClassUID="1.2.840.10008.5.1.4.1.1.13.1.3"; meta.MediaStorageSOPInstanceUID=generate_uid(); meta.TransferSyntaxUID=ExplicitVRLittleEndian
ds=FileDataset(out,{},file_meta=meta,preamble=b"\0"*128)
ds.SOPClassUID=meta.MediaStorageSOPClassUID; ds.SOPInstanceUID=meta.MediaStorageSOPInstanceUID
ds.StudyInstanceUID=generate_uid(); ds.SeriesInstanceUID=generate_uid(); ds.Modality="MG"; ds.PatientName="SYNTH^TOMO"; ds.PatientID="SYNTH"
ds.Rows,ds.Columns,ds.NumberOfFrames=H,W,N; ds.SamplesPerPixel=1; ds.PhotometricInterpretation="MONOCHROME2"
ds.BitsAllocated=16; ds.BitsStored=12; ds.HighBit=11; ds.PixelRepresentation=0; ds.PixelData=px.tobytes()
ds.is_little_endian=True; ds.is_implicit_VR=False; ds.save_as(out, write_like_original=False)
