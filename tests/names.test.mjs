import test from 'node:test'
import assert from 'node:assert/strict'
import {audioName} from '../src/mixer/direct.ts'

test('downloaded tracks are writable under Windows device-name rules',()=>{
  for(const name of ['CON','prn','Nul','aux','LPT1','COM2','COM¹','LPT²','conin$','conout$','NUL .live','PRN.take']) {
    assert.equal(audioName(name+'.mp3','audio/mpeg').name,'_'+name+'.mp3')
  }
  for(const name of ['Concert 1','Пример & микс !','LPT10','AUXILIARY','Comet','А. В.']) {
    assert.equal(audioName(name+'.m4a','audio/mp4').name,name.replace(/[. ]+$/,'')+'.m4a')
  }
  assert.equal(audioName('...:/Проверка? .mp3','audio/mpeg').name,'Проверка.mp3')
})
