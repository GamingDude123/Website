"""Makes the reference outputs that test/sd.pipeline.test.mjs compares the JavaScript pipeline against.

It runs the same SD-Turbo files through Python (onnxruntime, transformers' tokenizer and diffusers' own scheduler),
with a fixed sketch and fixed noise, and saves the intermediate and final results.

    pip install onnxruntime transformers diffusers torch pillow numpy
    python3 pix2pix/tools/sd_reference.py --models path/to/sd-turbo-ort-web --out path/to/reference

--models is a download of https://huggingface.co/schmuell/sd-turbo-ort-web (text_encoder/, unet/, vae_encoder/,
vae_decoder/, tokenizer/, scheduler/). test/fixtures/tokenizer.json and scheduler.json come from the same run.
"""
import argparse
import json, os
import numpy as np, onnxruntime as ort, torch
from PIL import Image, ImageDraw
from transformers import CLIPTokenizer
from diffusers import EulerDiscreteScheduler
ap = argparse.ArgumentParser()
ap.add_argument("--models", required=True)
ap.add_argument("--out", required=True)
args = ap.parse_args()
H = args.models
os.makedirs(args.out, exist_ok=True)
F = lambda name: os.path.join(args.out, name)
so=ort.SessionOptions(); so.log_severity_level=3
S=lambda n: ort.InferenceSession(f"{H}/{n}/model.onnx", so, providers=["CPUExecutionProvider"])
tok=CLIPTokenizer.from_pretrained(f"{H}/tokenizer")
prompts=["a cartoon cat, flat colors, bold outline","A Photo of a DOG!!  with   spaces","it's 2024: don't panic -- he'll see 3 cats & 4 dogs","pixel art castle, café ñandú ☃ 🙂","","x"*400,"the quick brown fox jumps over the lazy dog "*8,"  leading and trailing  ","a watercolor painting of a mountain lake at sunrise, soft light, highly detailed, trending on artstation"]
ids={p: tok(p,padding="max_length",max_length=77,truncation=True).input_ids for p in prompts}
json.dump(ids,open(F("tokenizer.json"),"w"),ensure_ascii=False)
sch=EulerDiscreteScheduler.from_pretrained(f"{H}/scheduler")
sch.set_timesteps(4); print("timesteps",sch.timesteps.tolist(),"sigmas",[round(float(s),4) for s in sch.sigmas])
json.dump({"timesteps":sch.timesteps.tolist(),"sigmas":[float(s) for s in sch.sigmas]},open(F("scheduler.json"),"w"))
# pipeline reference at 512, k=3 steps, fixed noise
W=512
im=Image.new("RGB",(W,W),"white"); d=ImageDraw.Draw(im)
d.ellipse([120,170,392,442],outline="black",width=8); d.polygon([(140,230),(160,110),(230,186)],outline="black",width=8); d.polygon([(372,230),(352,110),(282,186)],outline="black",width=8)
d.ellipse([200,270,230,300],outline="black",width=8); d.ellipse([282,270,312,300],outline="black",width=8); d.polygon([(244,330),(268,330),(256,350)],outline="black",width=8)
im.save(F("sketch.png"))
x=(np.asarray(im,dtype=np.float32)/127.5-1).transpose(2,0,1)[None]; x.astype(np.float32).tofile(F("sketch.f32"))
prompt="a cartoon cat, flat colors, bold outline"
emb=S("text_encoder").run(None,{"input_ids":np.array([ids[prompts[0]]],dtype=np.int32)})[0]
lat=S("vae_encoder").run(None,{"sample":x.astype(np.float16)})[0].astype(np.float32)*0.18215
noise=np.random.default_rng(7).standard_normal(lat.shape).astype(np.float32); noise.tofile(F("noise.f32"))
sch.set_timesteps(4); K=3; ts=sch.timesteps[4-K:]
sch._step_index=None; sch.set_begin_index(4-K)
xt=sch.add_noise(torch.from_numpy(lat),torch.from_numpy(noise),ts[:1])
un=S("unet")
for t in ts:
    xin=sch.scale_model_input(xt,t)
    eps=un.run(None,{"sample":xin.numpy().astype(np.float32),"timestep":np.array([int(t)],dtype=np.int64),"encoder_hidden_states":emb})[0]
    xt=sch.step(torch.from_numpy(eps),t,xt).prev_sample
    print("step",int(t),flush=True)
out=S("vae_decoder").run(None,{"latent_sample":(xt.numpy()/0.18215).astype(np.float32)})[0]
emb.tofile(F("emb.f32")); lat.tofile(F("enc_latent.f32")); xt.numpy().astype(np.float32).tofile(F("final_latent.f32")); out.astype(np.float32).tofile(F("out.f32"))
Image.fromarray(((np.clip(out[0],-1,1)+1)*127.5).astype(np.uint8).transpose(1,2,0)).save(F("out.png"))
print("ok", lat.shape, out.shape, "prompt ids ok", len(ids))
