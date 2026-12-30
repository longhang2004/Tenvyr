package io.tenvyr.gateway;

import io.netty.bootstrap.ServerBootstrap;
import io.netty.buffer.Unpooled;
import io.netty.channel.*;
import io.netty.channel.nio.NioEventLoopGroup;
import io.netty.channel.socket.SocketChannel;
import io.netty.channel.socket.nio.NioServerSocketChannel;
import io.netty.handler.codec.http.*;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.*;

public final class Gateway implements AutoCloseable {
    private final EventLoopGroup accept=new NioEventLoopGroup(1),io=new NioEventLoopGroup();
    private final ExecutorService requests=new ThreadPoolExecutor(4,16,30,TimeUnit.SECONDS,new ArrayBlockingQueue<>(256));
    private final SocketIo sockets;
    private final GatewayRoutes routes;
    private final LocalOrigin origins;
    private Channel server;
    private final byte[] desktopBearer;

    static Gateway desktop(String token) {
        if(token==null || !token.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("Expected a fresh 32-byte desktop token in lowercase hex");
        return new Gateway("http://127.0.0.1:3001",null,25_000,20_000,("Bearer "+token).getBytes(StandardCharsets.US_ASCII));
    }

    private boolean paired(FullHttpRequest request) {
        HttpHeaders headers=request.headers();
        return headers.getAll(HttpHeaderNames.ORIGIN).equals(java.util.List.of("tauri://localhost"))
            && headers.getAll(HttpHeaderNames.AUTHORIZATION).size()==1
            && java.security.MessageDigest.isEqual(desktopBearer,headers.get(HttpHeaderNames.AUTHORIZATION).getBytes(StandardCharsets.US_ASCII));
    }

    public Gateway(String orchestrator,String cors) { this(orchestrator,cors,25_000,20_000); }
    public Gateway(String orchestrator,String cors,long interval,long timeout) { this(orchestrator,cors,interval,timeout,null); }
    private Gateway(String orchestrator,String cors,long interval,long timeout,byte[] desktopBearer) { this.desktopBearer=desktopBearer;origins=new LocalOrigin(cors);sockets=new SocketIo(origins,interval,timeout);routes=new GatewayRoutes(orchestrator,sockets::broadcast); }
    public int start(String host,int port)throws InterruptedException {
        if(desktopBearer!=null && !"127.0.0.1".equals(host)) throw new IllegalArgumentException("Desktop gateway requires IPv4 loopback");
        server=new ServerBootstrap().group(accept,io).channel(NioServerSocketChannel.class).childHandler(new ChannelInitializer<SocketChannel>() {
            @Override protected void initChannel(SocketChannel channel) {channel.pipeline().addLast(new HttpServerCodec(),new HttpObjectAggregator(SocketIo.MAX_PAYLOAD),new SimpleChannelInboundHandler<FullHttpRequest>() {
                @Override protected void channelRead0(ChannelHandlerContext ctx,FullHttpRequest request) {
                    try {
                        QueryStringDecoder query=new QueryStringDecoder(request.uri());
                        final String path;
                        if(desktopBearer!=null) {
                            if(!paired(request)) {reply(ctx,request,403,"application/json","{}",null,false);return;}
                            path=GatewayRoutes.desktopPath(request.method().name(),query.rawPath());
                            if(path==null) {reply(ctx,request,404,"application/json","{}",null,false);return;}
                        } else {
                            if(sockets.handle(ctx,request,query))return;
                            path=query.rawPath();
                        }
                        String origin=request.headers().get(HttpHeaderNames.ORIGIN);
                        if(request.method().equals(HttpMethod.OPTIONS) && origins.enabled()) {reply(ctx,request,204,"text/plain","",origin,origins.httpAllowed(origin));return;}
                        if(request.content().readableBytes()>102_400) {reply(ctx,request,413,"application/json","{\"statusCode\":413,\"message\":\"request entity too large\"}",origin,origins.httpAllowed(origin));return;}
                        FullHttpRequest held=request.retainedDuplicate();
                        try {requests.execute(()->{
                            try {GatewayRoutes.Response response=routes.handle(held.method().equals(HttpMethod.HEAD)?"GET":held.method().name(),path,query.parameters(),held.content().toString(StandardCharsets.UTF_8));reply(ctx,held,response.status(),response.contentType(),response.body(),origin,origins.httpAllowed(origin));}
                            catch(RuntimeException e){reply(ctx,held,500,"application/json","{\"statusCode\":500,\"message\":\"Internal server error\"}",origin,origins.httpAllowed(origin));}
                            finally {held.release();}
                        });} catch(RejectedExecutionException e) {held.release();reply(ctx,request,503,"application/json","{\"statusCode\":503,\"message\":\"Service Unavailable\"}",origin,origins.httpAllowed(origin));}
                    } catch(RuntimeException e) {reply(ctx,request,400,"application/json","{\"statusCode\":400,\"message\":\"Bad Request\"}",null,false);}
                }
                @Override public void exceptionCaught(ChannelHandlerContext ctx,Throwable error) {ctx.close();}
            });}
        }).bind(host,port).sync().channel();
        return ((InetSocketAddress)server.localAddress()).getPort();
    }
    static void reply(ChannelHandlerContext ctx,FullHttpRequest request,int status,String contentType,String body,String origin,boolean cors) {
        byte[] bytes=body.getBytes(StandardCharsets.UTF_8);
        FullHttpResponse response=new DefaultFullHttpResponse(HttpVersion.HTTP_1_1,HttpResponseStatus.valueOf(status),request.method().equals(HttpMethod.HEAD)?Unpooled.EMPTY_BUFFER:Unpooled.wrappedBuffer(bytes));
        response.headers().set(HttpHeaderNames.CONTENT_TYPE,contentType).setInt(HttpHeaderNames.CONTENT_LENGTH,bytes.length);
        if(cors && origin!=null)response.headers().set(HttpHeaderNames.ACCESS_CONTROL_ALLOW_ORIGIN,origin).set(HttpHeaderNames.ACCESS_CONTROL_ALLOW_CREDENTIALS,"true").set(HttpHeaderNames.VARY,"Origin");
        if(request.method().equals(HttpMethod.OPTIONS)&&cors) {response.headers().set(HttpHeaderNames.ACCESS_CONTROL_ALLOW_METHODS,"GET,HEAD,PUT,PATCH,POST,DELETE");String headers=request.headers().get(HttpHeaderNames.ACCESS_CONTROL_REQUEST_HEADERS);if(headers!=null)response.headers().set(HttpHeaderNames.ACCESS_CONTROL_ALLOW_HEADERS,headers);}
        boolean keepAlive=HttpUtil.isKeepAlive(request);
        if(keepAlive)response.headers().set(HttpHeaderNames.CONNECTION,HttpHeaderValues.KEEP_ALIVE);
        ChannelFuture sent=ctx.writeAndFlush(response);if(!keepAlive)sent.addListener(ChannelFutureListener.CLOSE);
    }
    @Override public void close() {if(server!=null)server.close().awaitUninterruptibly();sockets.close();requests.shutdownNow();accept.shutdownGracefully(0,1,TimeUnit.SECONDS).awaitUninterruptibly();io.shutdownGracefully(0,1,TimeUnit.SECONDS).awaitUninterruptibly();}
    public static void main(String[] args)throws Exception {
        Map<String,String> env=System.getenv();
        boolean paired=env.containsKey("TENVYR_DESKTOP_TOKEN");
        Gateway gateway=paired ? desktop(env.get("TENVYR_DESKTOP_TOKEN")) :
            new Gateway(env.getOrDefault("ORCHESTRATOR_URL","http://127.0.0.1:3001"),env.get("CORS_ORIGIN"));
        int port=paired ? 7315 : Integer.parseInt(env.getOrDefault("GATEWAY_PORT","3000"));if(port==0)port=3000;
        gateway.start(paired ? "127.0.0.1" : env.getOrDefault("GATEWAY_HOST","127.0.0.1"),port);
        Runtime.getRuntime().addShutdownHook(new Thread(gateway::close));
        System.out.println("Gateway listening on http://localhost:"+port);
    }
}
