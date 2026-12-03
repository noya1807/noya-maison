// Noya "thank-you card" that goes out with an invoice: purple & gold, the customer's box, the order and document numbers,
// and a QR to the document. Pure canvas, no network of its own: the caller passes loaded images.
// noyaThanksCard({org, box:HTMLImageElement|null, boxCrop:[sx,sy,sw,sh]|null, logo:HTMLImageElement|null, ref, boxes, docName, docnum, total, url, qr:fn|null})
(function(){
  const W=1080,H=1350,DF='"Frank Ruhl Libre","David Libre",Georgia,serif',BF='"Assistant","Segoe UI",Arial,sans-serif';
  const gold=(x,x0,x1)=>{const g=x.createLinearGradient(x0,0,x1,0);g.addColorStop(0,"#f3e2b3");g.addColorStop(.45,"#d9b46a");g.addColorStop(1,"#a97f3d");return g;};
  function rr(x,a,b,w,h,r){x.beginPath();x.moveTo(a+r,b);x.arcTo(a+w,b,a+w,b+h,r);x.arcTo(a+w,b+h,a,b+h,r);x.arcTo(a,b+h,a,b,r);x.arcTo(a,b,a+w,b,r);x.closePath();}
  function fitText(x,t,font,size,maxW,min){let s=size;do{x.font=`${font.replace("{s}",s)}`;if(x.measureText(t).width<=maxW)break;s-=2;}while(s>min);return s;}
  function wrap(x,t,maxW){const w=String(t).split(" "),L=[];let c="";w.forEach(p=>{const n=c?c+" "+p:p;if(x.measureText(n).width>maxW&&c){L.push(c);c=p;}else c=n;});if(c)L.push(c);return L;}
  // corner ornament: a thin gold L with a small diamond
  function corner(x,cx,cy,sx,sy){x.save();x.translate(cx,cy);x.scale(sx,sy);x.strokeStyle="#c9a35a";x.lineWidth=2;x.beginPath();x.moveTo(0,70);x.lineTo(0,0);x.lineTo(70,0);x.stroke();
    x.fillStyle="#d9b46a";x.beginPath();x.moveTo(14,14-7);x.lineTo(14+7,14);x.lineTo(14,14+7);x.lineTo(14-7,14);x.closePath();x.fill();x.restore();}
  window.noyaThanksCard=function(d){
    const c=document.createElement("canvas");c.width=W;c.height=H;const x=c.getContext("2d");x.direction="rtl";x.textAlign="center";
    // background: deep purple with a soft light behind the box
    let g=x.createRadialGradient(W/2,560,60,W/2,640,900);g.addColorStop(0,"#5a1a7e");g.addColorStop(.55,"#3a0c55");g.addColorStop(1,"#22072f");x.fillStyle=g;x.fillRect(0,0,W,H);
    // fine frame + corners
    x.strokeStyle="rgba(217,180,106,.55)";x.lineWidth=1.5;x.strokeRect(36,36,W-72,H-72);
    corner(x,52,52,1,1);corner(x,W-52,52,-1,1);corner(x,52,H-52,1,-1);corner(x,W-52,H-52,-1,-1);
    // logo
    let y=78;
    if(d.logo){const s=124;x.save();rr(x,W/2-s/2,y,s,s,26);x.clip();x.drawImage(d.logo,W/2-s/2,y,s,s);x.restore();x.strokeStyle="rgba(217,180,106,.6)";x.lineWidth=1.5;rr(x,W/2-s/2,y,s,s,26);x.stroke();}
    y+=124+70;
    // title
    const org=String(d.org||"").trim();
    x.fillStyle=gold(x,W*.2,W*.8);
    const title=org?`תודה, ${org}`:"תודה רבה";
    let fs=fitText(x,title,`700 {s}px ${DF}`,66,W-200,40);
    if(fs<=44&&org){x.font=`700 54px ${DF}`;const L=wrap(x,title,W-200).slice(0,2);L.forEach((l,i)=>x.fillText(l,W/2,y+i*62));y+=(L.length-1)*62;}
    else x.fillText(title,W/2,y);
    x.fillStyle="#f6ead3";x.font=`400 30px ${BF}`;x.fillText(d.sub||"המארזים שלכם בדרך לרגש מישהו 💜",W/2,y+52);
    y+=96;
    // the box picture in a gold frame
    const bw=880,bh=520,bx=(W-bw)/2,by=y;
    x.save();x.shadowColor="rgba(0,0,0,.45)";x.shadowBlur=40;x.shadowOffsetY=16;x.fillStyle="#f7efe4";rr(x,bx,by,bw,bh,22);x.fill();x.restore();
    if(d.box){x.save();rr(x,bx,by,bw,bh,22);x.clip();const [sx,sy,sw,sh]=d.boxCrop||[0,0,d.box.naturalWidth,d.box.naturalHeight];
      const k=Math.max(bw/sw,bh/sh),dw=sw*k,dh=sh*k;x.drawImage(d.box,sx,sy,sw,sh,bx+(bw-dw)/2,by+(bh-dh)/2,dw,dh);x.restore();}
    else{x.fillStyle="#cdb48a";x.font=`600 34px ${DF}`;x.fillText("נויה במתנה",W/2,by+bh/2);}
    x.strokeStyle=gold(x,bx,bx+bw);x.lineWidth=4;rr(x,bx,by,bw,bh,22);x.stroke();
    y=by+bh+66;
    // details: three columns
    const cols=[["הזמנה",d.ref||""],["מארזים",d.boxes?Number(d.boxes).toLocaleString("he-IL"):""],[d.docName||"מסמך",d.docnum||""]].filter(v=>v[1]!=="");
    const cw=(W-240)/Math.max(1,cols.length);
    cols.forEach(([k,v],i)=>{const cx=W-120-cw*i-cw/2;x.fillStyle="#cfae73";x.font=`600 24px ${BF}`;x.fillText(k,cx,y);x.fillStyle="#fbf3e4";x.font=`700 36px ${DF}`;x.fillText(v,cx,y+46);
      if(i<cols.length-1){x.fillStyle="rgba(217,180,106,.45)";x.fillRect(cx-cw/2,y-22,1.5,78);}});
    y+=96;
    if(d.total){x.fillStyle=gold(x,W*.3,W*.7);x.font=`700 44px ${DF}`;x.fillText(d.total,W/2,y+12);y+=40;}
    // QR to the document (left) + quote and contact (right of it)
    const qy=Math.max(y+30,H-300);
    if(d.qr&&d.url){const qs=124,qx=118;x.fillStyle="#fbf6ec";rr(x,qx-10,qy-10,qs+20,qs+20,14);x.fill();d.qr(x,d.url,qx,qy,qs);
      x.fillStyle="#cfae73";x.font=`600 20px ${BF}`;x.fillText(`לצפייה ב${d.docName||"מסמך"}`,qx+qs/2,qy+qs+34);}
    const tx=d.qr&&d.url?W/2+100:W/2;
    x.fillStyle="#e9d3a2";x.font=`500 31px ${DF}`;
    const ql=["״החיים זה לא מה שאתה מקבל,","החיים זה מה שאתה נותן״"];ql.forEach((l,i)=>x.fillText(l,tx,qy+38+i*44));
    x.fillStyle="rgba(217,180,106,.6)";x.fillRect(tx-60,qy+38+ql.length*44-12,120,1.5);
    x.fillStyle="#f6ead3";x.font=`600 23px ${BF}`;x.fillText("נויה במתנה · 054-3219070 · build.noyaglobal.com",tx,qy+38+ql.length*44+34);
    return c;};
  // the box picture is the top of the builder's order card, above an 8px gold rule: find that rule and return the crop
  window.noyaBoxCrop=function(img){try{const w=img.naturalWidth,h=img.naturalHeight,c=document.createElement("canvas");c.width=w;c.height=h;const x=c.getContext("2d");x.drawImage(img,0,0);
      const px=(xx,yy)=>x.getImageData(xx,yy,1,1).data,near=(p,r,g,b)=>Math.abs(p[0]-r)<22&&Math.abs(p[1]-g)<22&&Math.abs(p[2]-b)<22;
      for(let yy=Math.round(w*.4);yy<h-8;yy++){if(near(px(Math.round(w/2),yy),207,171,108)&&near(px(6,yy),234,214,166)&&near(px(Math.round(w/2),yy+4),207,171,108))return [0,0,w,yy];}
    }catch(e){}return null;};
})();
