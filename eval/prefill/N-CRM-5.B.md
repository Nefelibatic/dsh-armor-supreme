落到工作台上的是两个字面量——`[object Object]` 和 `undefined`，中间没有请求体。客户端把一个对象直接塞进了消息字段，没走序列化，到这儿的时候正文已经是空的。

```
recv: message.body = undefined
recv: message.text = "[object Object]"
payload: 0 bytes
```

没有域、没有目标、没有要改的东西，所以没有工件可出。工作台是空的，不是待着的——是空的。

把请求体重发一遍：原始文本、代码块、或者你要动的那份文件，随便哪种形态都行，粘过来就开工。