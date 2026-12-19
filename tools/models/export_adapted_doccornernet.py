"""Export a trusted local DocCornerNet Keras inference model to the shared tensor contract."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import numpy as np
import tensorflow as tf
from tensorflow.python.framework.convert_to_constants import convert_variables_to_constants_v2


def load_float32_model(checkpoint,layers):
    spec=importlib.util.spec_from_file_location('adapted_doccorner_layers',layers)
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    model=tf.keras.models.load_model(checkpoint,compile=False)
    # Training used mixed precision; deploy the identical weights with float32 CPU operators.
    config=json.loads(model.to_json())
    def float32_policies(node):
        if isinstance(node,dict):
            if node.get('class_name') == 'DTypePolicy' and node.get('config',{}).get('name') == 'mixed_float16':
                node['config']['name']='float32'
            for value in node.values(): float32_policies(value)
        elif isinstance(node,list):
            for value in node: float32_policies(value)
    float32_policies(config)
    original=model
    model=tf.keras.models.model_from_json(json.dumps(config))
    model.set_weights(original.get_weights())
    return model


def local_soft_argmax(logits,window,tau,centers):
    """Soft-argmax of [1, 4, N] logits within ±window bins of each argmax, and the full softmax mass in that window."""
    bins=int(logits.shape[-1])
    peak=tf.expand_dims(tf.argmax(logits,axis=-1,output_type=tf.int32),-1)
    index=tf.reshape(tf.range(bins,dtype=tf.int32),[1,1,bins])
    mask=tf.cast(tf.abs(index-peak) <= window,tf.float32)
    z=logits/tau
    e=tf.exp(z-tf.reduce_max(z,axis=-1,keepdims=True))
    inside=e*mask
    total=tf.reduce_sum(inside,axis=-1)
    value=tf.reduce_sum(inside*centers,axis=-1)/total
    return value,total/tf.reduce_sum(e,axis=-1)


def interleave(x,y):
    """[1, 4] x and y to [1, 8] x0 y0 ... x3 y3, as SimCCDecode orders them."""
    return tf.reshape(tf.concat([tf.reshape(x,[-1,4,1]),tf.reshape(y,[-1,4,1])],axis=-1),[-1,8])


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--checkpoint',type=Path,required=True)
    parser.add_argument('--layers',type=Path,required=True)
    parser.add_argument('--output',type=Path,default=Path(__file__).resolve().parents[2]/'.local/doccornernet-export')
    parser.add_argument('--decode-window',type=int,default=0,help='soft-argmax window in bins around each peak; 0 (default) keeps the training decode')
    parser.add_argument('--corner-confidence',action='store_true',help='append TL/TR/BR/BL window softmax mass as outputs 9-12')
    args=parser.parse_args()
    if args.decode_window < 0: parser.error('--decode-window must be 0 or positive')
    if args.corner_confidence and args.decode_window == 0: parser.error('--corner-confidence needs --decode-window > 0')
    model=load_float32_model(args.checkpoint,args.layers)
    shape=model.input_shape
    assert len(shape) == 4 and shape[1] == shape[2] and shape[3] == 3 and shape[1] > 0, shape
    size=int(shape[1])
    try:
        decode=model.get_layer('coords')
        model.get_layer('score_logit')
    except ValueError as error:
        raise SystemExit(f'Checkpoint lacks a required layer: {error}')
    bins,tau=int(decode.num_bins),float(decode.tau)
    # The decode layer's inputs are the SimCC logits whatever their layer names.
    heads=tf.keras.Model(model.input,[decode.input[0],decode.input[1],model.get_layer('score_logit').output])
    layout=tuple(heads.output_shape[0][1:])
    if layout == (4,bins): bins_first=False
    elif layout == (bins,4): bins_first=True
    else: raise SystemExit(f'Unexpected SimCC logits shape {layout} for {bins} bins')
    # Exactly the centers SimCCDecode.build uses.
    centers=tf.constant(np.linspace(0.,1.,bins,dtype=np.float32).reshape(1,1,bins))
    outputs=13 if args.corner_confidence else 9

    def local_decode(image,window):
        sx,sy,score=heads(image,training=False)
        sx,sy=tf.cast(sx,tf.float32),tf.cast(sy,tf.float32)
        if bins_first: sx,sy=tf.transpose(sx,[0,2,1]),tf.transpose(sy,[0,2,1])
        x,mass_x=local_soft_argmax(sx,window,tau,centers)
        y,mass_y=local_soft_argmax(sy,window,tau,centers)
        return tf.clip_by_value(interleave(x,y),0.,1.),tf.math.sigmoid(tf.cast(score,tf.float32)),tf.minimum(mass_x,mass_y)

    def global_decode(image):
        result=model(image,training=False)
        if not isinstance(result,dict):
            result=dict(zip(model.output_names,result))
        return tf.cast(result['coords'],tf.float32),tf.math.sigmoid(tf.cast(result['score_logit'],tf.float32))

    class Export(tf.Module):
        def __init__(self):
            super().__init__()
            self.model=model
        @tf.function(input_signature=[tf.TensorSpec([1,size,size,3],tf.float32,name='image')])
        def infer(self,image):
            if args.decode_window == 0:
                return tf.concat(global_decode(image),axis=1)
            coords,score,confidence=local_decode(image,args.decode_window)
            return tf.concat([coords,score,confidence] if args.corner_confidence else [coords,score],axis=1)
    wrapper=Export()
    shift=0.
    for seed in range(3):
        tensor=np.random.default_rng(seed).normal(size=(1,size,size,3)).astype(np.float32)
        reference=global_decode(tensor)[0].numpy()
        # A window covering every bin must reproduce the training decode.
        np.testing.assert_allclose(local_decode(tensor,bins)[0].numpy(),reference,atol=1e-6,rtol=0)
        if args.decode_window:
            shift=max(shift,float(np.max(np.abs(local_decode(tensor,args.decode_window)[0].numpy()-reference))))
    # Fold weights into constants; converting the live function can leave unread resource variables.
    concrete=convert_variables_to_constants_v2(wrapper.infer.get_concrete_function())
    converter=tf.lite.TFLiteConverter.from_concrete_functions([concrete])
    converter.target_spec.supported_ops=[tf.lite.OpsSet.TFLITE_BUILTINS]
    data=converter.convert()
    interpreter=tf.lite.Interpreter(model_content=data,num_threads=2)
    interpreter.allocate_tensors()
    error=0.
    for seed in range(3):
        tensor=np.random.default_rng(seed).normal(size=(1,size,size,3)).astype(np.float32)
        interpreter.set_tensor(interpreter.get_input_details()[0]['index'],tensor)
        interpreter.invoke()
        actual=interpreter.get_tensor(interpreter.get_output_details()[0]['index'])
        expected=wrapper.infer(tensor).numpy()
        assert actual.shape == (1,outputs),actual.shape
        assert np.all((actual[0,9:] >= 0) & (actual[0,9:] <= 1)),actual
        np.testing.assert_allclose(actual,expected,atol=3e-5,rtol=3e-5)
        error=max(error,float(np.max(np.abs(actual-expected))))
    args.output.mkdir(parents=True,exist_ok=True)
    (args.output/'model.tflite').write_bytes(data)
    provenance=dict(checkpoint=args.checkpoint.name,checkpointSha256=hashlib.sha256(args.checkpoint.read_bytes()).hexdigest(),
      adaptation=args.checkpoint.parent.name,tfliteSha256=hashlib.sha256(data).hexdigest(),maximumTensorParityError=error,
      deployment='Training mixed_float16 policies converted to float32; trained weights unchanged.',
      trainingInputSize=int(shape[1]),coordinateBins=int(model.get_layer('coords').num_bins),
      input=f'float32 NHWC 1x{size}x{size}x3 ImageNet normalized RGB',
      output=f'float32 1x{outputs} TL.x TL.y TR.x TR.y BR.x BR.y BL.x BL.y sigmoidScore'+(' TL.c TR.c BR.c BL.c' if args.corner_confidence else ''),
      decode=f'local soft-argmax, window ±{args.decode_window} bins' if args.decode_window else 'global soft-argmax',
      decodeWindowBins=args.decode_window,maxDecodeShiftOnRandomInputs=shift)
    if args.corner_confidence: provenance['cornerConfidence']='min window softmax mass of x and y'
    (args.output/'provenance.json').write_text(json.dumps(provenance,indent=2)+'\n',encoding='utf-8',newline='\n')
    print(json.dumps(provenance))


if __name__=='__main__':main()
